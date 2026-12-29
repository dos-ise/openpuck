package io.github.safijari.openpuck;

import android.app.AlertDialog;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.hardware.usb.UsbConfiguration;
import android.hardware.usb.UsbConstants;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbDeviceConnection;
import android.hardware.usb.UsbEndpoint;
import android.hardware.usb.UsbInterface;
import android.hardware.usb.UsbManager;
import android.os.Build;
import android.util.Base64;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

/**
 * Backs the WebUSB shim in {@code src/lib/native/usb.ts} with Android's
 * UsbManager. The JS side owns all WebUSB semantics; this plugin exposes the
 * device list, the runtime permission flow, and bulk/control transfers.
 *
 * <p>Capacitor runs every plugin method on a single shared task thread, so
 * transfers are handed off to per-device read/write executors and resolved
 * asynchronously. A read stays pending until data arrives, is superseded by a
 * newer read, or the device detaches.
 */
@CapacitorPlugin(name = "UsbBridge")
public class UsbBridgePlugin extends Plugin {

    private static final String ACTION_USB_PERMISSION = "io.github.safijari.openpuck.USB_PERMISSION";
    private static final String EXTRA_PERMISSION_REQUEST_CODE = "permissionRequestCode";

    // One bulkTransfer attempt blocks at most this long before the read loop
    // re-checks its cancel/detach flags.
    private static final int READ_SLICE_MS = 200;
    private static final int WRITE_TIMEOUT_MS = 3000;
    private static final int CONTROL_TIMEOUT_MS = 2000;
    private static final int MAX_READ_LENGTH = 64 * 1024;
    private static final int FIRST_PERMISSION_REQUEST_CODE = 1000;

    private final Map<String, Session> sessions = new ConcurrentHashMap<>();
    private final Map<Integer, PluginCall> permissionCalls = new ConcurrentHashMap<>();
    private int nextPermissionRequestCode = FIRST_PERMISSION_REQUEST_CODE;
    private boolean receiverRegistered = false;

    private final BroadcastReceiver receiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            String action = intent.getAction();
            if (ACTION_USB_PERMISSION.equals(action)) {
                handlePermissionResult(intent);
            } else if (UsbManager.ACTION_USB_DEVICE_ATTACHED.equals(action)) {
                UsbDevice device = getUsbDeviceExtra(intent);
                if (device != null && usbManager().hasPermission(device)) {
                    emitEvent("connect", describeDevice(device));
                }
            } else if (UsbManager.ACTION_USB_DEVICE_DETACHED.equals(action)) {
                UsbDevice device = getUsbDeviceExtra(intent);
                if (device != null) handleDetached(device);
            }
        }
    };

    private UsbManager usbManager() {
        return (UsbManager) getContext().getSystemService(Context.USB_SERVICE);
    }

    @Override
    public void load() {
        IntentFilter filter = new IntentFilter();
        filter.addAction(ACTION_USB_PERMISSION);
        filter.addAction(UsbManager.ACTION_USB_DEVICE_ATTACHED);
        filter.addAction(UsbManager.ACTION_USB_DEVICE_DETACHED);
        Intent sticky = ContextCompat.registerReceiver(
            getContext(),
            receiver,
            filter,
            ContextCompat.RECEIVER_NOT_EXPORTED
        );
        receiverRegistered = true;
        // A device attached before the receiver existed is delivered as the
        // sticky intent rather than through onReceive.
        if (sticky != null && UsbManager.ACTION_USB_DEVICE_ATTACHED.equals(sticky.getAction())) {
            UsbDevice device = getUsbDeviceExtra(sticky);
            if (device != null && usbManager().hasPermission(device)) {
                emitEvent("connect", describeDevice(device));
            }
        }
    }

    @Override
    protected void handleOnDestroy() {
        if (receiverRegistered) {
            try {
                getContext().unregisterReceiver(receiver);
            } catch (IllegalArgumentException ignored) {
                // Already unregistered by the system during teardown.
            }
            receiverRegistered = false;
        }
        for (Session s : new ArrayList<>(sessions.values())) s.shutdown();
        sessions.clear();
        for (PluginCall call : permissionCalls.values()) {
            call.reject("USB permission request cancelled");
        }
        permissionCalls.clear();
        super.handleOnDestroy();
    }

    // ---- device discovery and permissions ----

    @PluginMethod
    public void getDevices(PluginCall call) {
        try {
            UsbManager manager = usbManager();
            JSArray devices = new JSArray();
            for (UsbDevice d : manager.getDeviceList().values()) {
                // WebUSB only exposes devices the origin was granted; Android's
                // grant lives for the current attachment, so hasPermission() is
                // the equivalent check.
                if (manager.hasPermission(d)) devices.put(describeDevice(d));
            }
            JSObject res = new JSObject();
            res.put("devices", devices);
            call.resolve(res);
        } catch (Exception e) {
            call.reject("getDevices failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void requestDevice(PluginCall call) {
        try {
            JSArray filters = call.getArray("filters");
            List<UsbDevice> matches = new ArrayList<>();
            for (UsbDevice d : usbManager().getDeviceList().values()) {
                if (matchesFilters(d, filters)) matches.add(d);
            }
            if (matches.isEmpty()) {
                call.reject(
                    "No compatible USB device found — plug the puck in and make sure it enumerates as a WebUSB device"
                );
                return;
            }
            // A single candidate skips the list and goes straight to Android's
            // permission prompt.
            if (matches.size() == 1) {
                requestPermissionForDevice(call, matches.get(0));
                return;
            }
            showDevicePicker(call, matches);
        } catch (Exception e) {
            call.reject("requestDevice failed: " + e.getMessage());
        }
    }

    private void showDevicePicker(PluginCall call, List<UsbDevice> matches) {
        String[] labels = new String[matches.size()];
        for (int i = 0; i < matches.size(); i++) labels[i] = describeLabel(matches.get(i));
        getActivity()
            .runOnUiThread(() -> {
                final boolean[] settled = { false };
                new AlertDialog.Builder(getActivity())
                    .setTitle("Select USB device")
                    .setItems(
                        labels,
                        (d, which) -> {
                            if (settled[0]) return;
                            settled[0] = true;
                            requestPermissionForDevice(call, matches.get(which));
                        }
                    )
                    .setNegativeButton(
                        "Cancel",
                        (d, which) -> {
                            if (!settled[0]) {
                                settled[0] = true;
                                call.reject("No device selected");
                            }
                        }
                    )
                    .setOnCancelListener(
                        d -> {
                            if (!settled[0]) {
                                settled[0] = true;
                                call.reject("No device selected");
                            }
                        }
                    )
                    .show();
            });
    }

    private void requestPermissionForDevice(PluginCall call, UsbDevice device) {
        try {
            UsbManager manager = usbManager();
            if (manager.hasPermission(device)) {
                JSObject res = new JSObject();
                res.put("device", describeDevice(device));
                call.resolve(res);
                return;
            }
            int requestCode;
            synchronized (this) {
                requestCode = nextPermissionRequestCode++;
            }
            Intent intent = new Intent(ACTION_USB_PERMISSION);
            // targetSdk 36 rejects mutable PendingIntents without an explicit
            // package/component, and UsbManager needs mutability to fill in
            // EXTRA_DEVICE and EXTRA_PERMISSION_GRANTED.
            intent.setPackage(getContext().getPackageName());
            intent.putExtra(EXTRA_PERMISSION_REQUEST_CODE, requestCode);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) flags |= PendingIntent.FLAG_MUTABLE;
            PendingIntent pi = PendingIntent.getBroadcast(getContext(), requestCode, intent, flags);
            permissionCalls.put(requestCode, call);
            manager.requestPermission(device, pi);
        } catch (Exception e) {
            call.reject("requestPermission failed: " + e.getMessage());
        }
    }

    private void handlePermissionResult(Intent intent) {
        int requestCode = intent.getIntExtra(EXTRA_PERMISSION_REQUEST_CODE, -1);
        UsbDevice device = getUsbDeviceExtra(intent);
        boolean granted = intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false);
        PluginCall call = permissionCalls.remove(requestCode);
        if (call == null) return;
        if (granted && device != null) {
            JSObject res = new JSObject();
            res.put("device", describeDevice(device));
            call.resolve(res);
        } else {
            call.reject("Permission denied");
        }
    }

    private void handleDetached(UsbDevice device) {
        String key = device.getDeviceName();
        Session s = sessions.remove(key);
        if (s != null) s.shutdown();
        JSObject info = new JSObject();
        info.put("deviceId", key);
        info.put("vendorId", device.getVendorId());
        info.put("productId", device.getProductId());
        emitEvent("disconnect", info);
    }

    private void emitEvent(String type, JSObject device) {
        JSObject payload = new JSObject();
        payload.put("type", type);
        payload.put("device", device);
        notifyListeners("usbEvent", payload);
    }

    // ---- open / claim ----

    @PluginMethod
    public void open(PluginCall call) {
        String key = call.getString("deviceId");
        if (key == null) {
            call.reject("deviceId is required");
            return;
        }
        try {
            UsbDevice device = findDevice(key);
            if (device == null) {
                call.reject("device not attached");
                return;
            }
            UsbManager manager = usbManager();
            if (!manager.hasPermission(device)) {
                call.reject("Permission denied");
                return;
            }
            Session previous = sessions.remove(key);
            if (previous != null) previous.shutdown();
            UsbDeviceConnection conn = manager.openDevice(device);
            if (conn == null) {
                call.reject("openDevice failed — device busy or permission denied");
                return;
            }
            sessions.put(key, new Session(key, device, conn));
            call.resolve();
        } catch (Exception e) {
            call.reject("open failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void selectConfiguration(PluginCall call) {
        Session s = session(call, call.getString("deviceId"));
        if (s == null) return;
        JSObject cfg = describeConfiguration(s.device);
        if (cfg == null) {
            call.reject("device has no USB configuration");
            return;
        }
        JSObject res = new JSObject();
        res.put("configuration", cfg);
        call.resolve(res);
    }

    @PluginMethod
    public void claimInterface(PluginCall call) {
        Session s = session(call, call.getString("deviceId"));
        if (s == null) return;
        Integer ifNum = call.getInt("interfaceNumber");
        if (ifNum == null) {
            call.reject("interfaceNumber is required");
            return;
        }
        UsbDeviceConnection conn = s.connection;
        if (conn == null) {
            call.reject("device not open");
            return;
        }
        UsbInterface itf = findInterface(s.device, ifNum);
        if (itf == null) {
            call.reject("interface " + ifNum + " not found");
            return;
        }
        try {
            // force=true detaches the kernel driver (usbfs) so a CDC or HID
            // driver cannot hold the vendor interface.
            boolean ok = conn.claimInterface(itf, true);
            if (!ok) {
                call.reject("claimInterface(" + ifNum + ") failed — device busy or kernel driver refused");
                return;
            }
            s.claimed.put(ifNum, itf);
            for (int i = 0; i < itf.getEndpointCount(); i++) {
                UsbEndpoint ep = itf.getEndpoint(i);
                if (ep.getDirection() == UsbConstants.USB_DIR_IN) {
                    s.inEndpoints.put(ep.getEndpointNumber(), ep);
                } else {
                    s.outEndpoints.put(ep.getEndpointNumber(), ep);
                }
            }
            call.resolve();
        } catch (Exception e) {
            call.reject("claimInterface failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void releaseInterface(PluginCall call) {
        Session s = session(call, call.getString("deviceId"));
        if (s == null) return;
        Integer ifNum = call.getInt("interfaceNumber");
        if (ifNum == null) {
            call.reject("interfaceNumber is required");
            return;
        }
        UsbInterface itf = s.claimed.remove(ifNum);
        UsbDeviceConnection conn = s.connection;
        if (itf == null || conn == null) {
            call.resolve();
            return;
        }
        try {
            conn.releaseInterface(itf);
            call.resolve();
        } catch (Exception e) {
            call.reject("releaseInterface failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void close(PluginCall call) {
        String key = call.getString("deviceId");
        if (key == null) {
            call.reject("deviceId is required");
            return;
        }
        Session s = sessions.remove(key);
        if (s != null) s.shutdown();
        call.resolve();
    }

    // ---- transfers ----

    @PluginMethod
    public void transferOut(PluginCall call) {
        Session s = session(call, call.getString("deviceId"));
        if (s == null) return;
        Integer endpointNumber = call.getInt("endpointNumber");
        if (endpointNumber == null) {
            call.reject("endpointNumber is required");
            return;
        }
        byte[] data;
        try {
            String encoded = call.getString("data", "");
            data = Base64.decode(encoded == null ? "" : encoded, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            call.reject("invalid base64 data");
            return;
        }
        try {
            s.writeExec.execute(() -> {
                UsbDeviceConnection conn = s.connection;
                UsbEndpoint ep = s.outEndpoints.get(endpointNumber);
                if (conn == null || ep == null) {
                    call.reject("device not open or no OUT endpoint " + endpointNumber);
                    return;
                }
                try {
                    int n = conn.bulkTransfer(ep, data, data.length, WRITE_TIMEOUT_MS);
                    if (n < 0) {
                        call.reject("bulk transfer out failed");
                        return;
                    }
                    JSObject res = new JSObject();
                    res.put("status", "ok");
                    res.put("bytesWritten", n);
                    call.resolve(res);
                } catch (Exception e) {
                    call.reject("transferOut failed: " + e.getMessage());
                }
            });
        } catch (RuntimeException e) {
            call.reject("device closed");
        }
    }

    @PluginMethod
    public void transferIn(PluginCall call) {
        Session s = session(call, call.getString("deviceId"));
        if (s == null) return;
        Integer endpointNumber = call.getInt("endpointNumber");
        if (endpointNumber == null) {
            call.reject("endpointNumber is required");
            return;
        }
        Integer lengthOpt = call.getInt("length", 256);
        int length = lengthOpt == null ? 256 : lengthOpt;
        if (length <= 0 || length > MAX_READ_LENGTH) {
            call.reject("invalid transfer length " + length);
            return;
        }
        s.submitRead(call, endpointNumber, length);
    }

    @PluginMethod
    public void controlTransferOut(PluginCall call) {
        Session s = session(call, call.getString("deviceId"));
        if (s == null) return;
        Integer request = call.getInt("request");
        if (request == null) {
            call.reject("request is required");
            return;
        }
        byte[] data;
        try {
            String encoded = call.getString("data", "");
            data = Base64.decode(encoded == null ? "" : encoded, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            call.reject("invalid base64 data");
            return;
        }
        final int requestType =
            UsbConstants.USB_DIR_OUT |
            requestTypeBits(call.getString("requestType", "vendor")) |
            recipientBits(call.getString("recipient", "device"));
        final int value = intOr(call.getInt("value", 0), 0);
        final int index = intOr(call.getInt("index", 0), 0);
        try {
            s.writeExec.execute(() -> {
                UsbDeviceConnection conn = s.connection;
                if (conn == null) {
                    call.reject("device not open");
                    return;
                }
                try {
                    int n = conn.controlTransfer(
                        requestType,
                        request,
                        value,
                        index,
                        data,
                        data.length,
                        CONTROL_TIMEOUT_MS
                    );
                    if (n < 0) {
                        call.reject("control transfer out failed");
                        return;
                    }
                    JSObject res = new JSObject();
                    res.put("status", "ok");
                    res.put("bytesWritten", n);
                    call.resolve(res);
                } catch (Exception e) {
                    call.reject("controlTransferOut failed: " + e.getMessage());
                }
            });
        } catch (RuntimeException e) {
            call.reject("device closed");
        }
    }

    @PluginMethod
    public void controlTransferIn(PluginCall call) {
        Session s = session(call, call.getString("deviceId"));
        if (s == null) return;
        Integer request = call.getInt("request");
        if (request == null) {
            call.reject("request is required");
            return;
        }
        Integer lengthOpt = call.getInt("length", 0);
        int length = lengthOpt == null ? 0 : lengthOpt;
        if (length < 0 || length > MAX_READ_LENGTH) {
            call.reject("invalid transfer length " + length);
            return;
        }
        final int requestType =
            UsbConstants.USB_DIR_IN |
            requestTypeBits(call.getString("requestType", "vendor")) |
            recipientBits(call.getString("recipient", "device"));
        final int value = intOr(call.getInt("value", 0), 0);
        final int index = intOr(call.getInt("index", 0), 0);
        final byte[] data = new byte[length];
        try {
            s.writeExec.execute(() -> {
                UsbDeviceConnection conn = s.connection;
                if (conn == null) {
                    call.reject("device not open");
                    return;
                }
                try {
                    int n = conn.controlTransfer(
                        requestType,
                        request,
                        value,
                        index,
                        data,
                        length,
                        CONTROL_TIMEOUT_MS
                    );
                    if (n < 0) {
                        call.reject("control transfer in failed");
                        return;
                    }
                    JSObject res = new JSObject();
                    res.put("status", "ok");
                    res.put("data", Base64.encodeToString(Arrays.copyOf(data, n), Base64.NO_WRAP));
                    call.resolve(res);
                } catch (Exception e) {
                    call.reject("controlTransferIn failed: " + e.getMessage());
                }
            });
        } catch (RuntimeException e) {
            call.reject("device closed");
        }
    }

    // ---- helpers ----

    private Session session(PluginCall call, String key) {
        if (key == null) {
            call.reject("deviceId is required");
            return null;
        }
        Session s = sessions.get(key);
        if (s == null || s.connection == null) {
            call.reject("device not open");
            return null;
        }
        return s;
    }

    private static int intOr(Integer value, int fallback) {
        return value == null ? fallback : value;
    }

    private static int requestTypeBits(String requestType) {
        if ("class".equals(requestType)) return UsbConstants.USB_TYPE_CLASS;
        if ("vendor".equals(requestType)) return UsbConstants.USB_TYPE_VENDOR;
        return UsbConstants.USB_TYPE_STANDARD;
    }

    private static int recipientBits(String recipient) {
        // USB_RECIP_* live in the kernel headers, not in the public SDK.
        if ("interface".equals(recipient)) return 0x01;
        if ("endpoint".equals(recipient)) return 0x02;
        if ("other".equals(recipient)) return 0x03;
        return 0x00;
    }

    private static void resolveTransfer(PluginCall call, String status, byte[] data) {
        JSObject res = new JSObject();
        res.put("status", status);
        if (data != null) res.put("data", Base64.encodeToString(data, Base64.NO_WRAP));
        call.resolve(res);
    }

    @SuppressWarnings("deprecation")
    private static UsbDevice getUsbDeviceExtra(Intent intent) {
        return intent.getParcelableExtra(UsbManager.EXTRA_DEVICE);
    }

    private UsbDevice findDevice(String key) {
        for (UsbDevice d : usbManager().getDeviceList().values()) {
            if (key.equals(d.getDeviceName())) return d;
        }
        return null;
    }

    private static UsbInterface findInterface(UsbDevice device, int interfaceNumber) {
        for (int c = 0; c < device.getConfigurationCount(); c++) {
            UsbConfiguration cfg = device.getConfiguration(c);
            for (int i = 0; i < cfg.getInterfaceCount(); i++) {
                UsbInterface itf = cfg.getInterface(i);
                if (itf.getId() == interfaceNumber) return itf;
            }
        }
        return null;
    }

    private static boolean matchesFilters(UsbDevice device, JSArray filters) {
        if (filters == null || filters.length() == 0) return true;
        for (int i = 0; i < filters.length(); i++) {
            JSONObject f = filters.optJSONObject(i);
            if (f != null && matchesFilter(device, f)) return true;
        }
        return false;
    }

    private static boolean matchesFilter(UsbDevice device, JSONObject f) {
        if (hasValue(f, "vendorId") && f.optInt("vendorId", -1) != device.getVendorId()) return false;
        if (hasValue(f, "productId") && f.optInt("productId", -1) != device.getProductId()) return false;
        if (hasValue(f, "serialNumber")) {
            String want = f.optString("serialNumber", null);
            String have = safeSerial(device);
            if (want == null || have == null || !want.equals(have)) return false;
        }
        boolean hasClass = hasValue(f, "classCode");
        boolean hasSubclass = hasValue(f, "subclassCode");
        boolean hasProtocol = hasValue(f, "protocolCode");
        if (hasClass || hasSubclass || hasProtocol) {
            boolean found = false;
            for (int c = 0; c < device.getConfigurationCount() && !found; c++) {
                UsbConfiguration cfg = device.getConfiguration(c);
                for (int j = 0; j < cfg.getInterfaceCount() && !found; j++) {
                    UsbInterface itf = cfg.getInterface(j);
                    if (hasClass && f.optInt("classCode", -1) != itf.getInterfaceClass()) continue;
                    if (hasSubclass && f.optInt("subclassCode", -1) != itf.getInterfaceSubclass()) continue;
                    if (hasProtocol && f.optInt("protocolCode", -1) != itf.getInterfaceProtocol()) continue;
                    found = true;
                }
            }
            if (!found) return false;
        }
        return true;
    }

    private static boolean hasValue(JSONObject o, String key) {
        return o.has(key) && !o.isNull(key);
    }

    private JSObject describeDevice(UsbDevice d) {
        JSObject o = new JSObject();
        o.put("deviceId", d.getDeviceName());
        o.put("vendorId", d.getVendorId());
        o.put("productId", d.getProductId());
        o.put("deviceName", d.getDeviceName());
        o.put("serialNumber", safeSerial(d));
        o.put("manufacturerName", safeManufacturerName(d));
        o.put("productName", safeProductName(d));
        JSObject cfg = describeConfiguration(d);
        if (cfg != null) o.put("configuration", cfg);
        return o;
    }

    private static JSObject describeConfiguration(UsbDevice d) {
        if (d.getConfigurationCount() == 0) return null;
        UsbConfiguration cfg = d.getConfiguration(0);
        JSObject c = new JSObject();
        c.put("configurationValue", cfg.getId());
        JSArray interfaces = new JSArray();
        for (int i = 0; i < cfg.getInterfaceCount(); i++) {
            UsbInterface itf = cfg.getInterface(i);
            JSObject io = new JSObject();
            io.put("interfaceNumber", itf.getId());
            JSObject alt = describeAlternate(itf);
            io.put("alternate", alt);
            JSArray alts = new JSArray();
            alts.put(alt);
            io.put("alternates", alts);
            interfaces.put(io);
        }
        c.put("interfaces", interfaces);
        return c;
    }

    private static JSObject describeAlternate(UsbInterface itf) {
        JSObject alt = new JSObject();
        alt.put("alternateSetting", itf.getAlternateSetting());
        alt.put("interfaceClass", itf.getInterfaceClass());
        alt.put("interfaceSubclass", itf.getInterfaceSubclass());
        alt.put("interfaceProtocol", itf.getInterfaceProtocol());
        JSArray endpoints = new JSArray();
        for (int j = 0; j < itf.getEndpointCount(); j++) {
            UsbEndpoint ep = itf.getEndpoint(j);
            JSObject e = new JSObject();
            e.put("endpointNumber", ep.getEndpointNumber());
            e.put("direction", ep.getDirection() == UsbConstants.USB_DIR_IN ? "in" : "out");
            e.put("type", endpointTypeName(ep.getType()));
            e.put("packetSize", ep.getMaxPacketSize());
            endpoints.put(e);
        }
        alt.put("endpoints", endpoints);
        return alt;
    }

    private static String endpointTypeName(int type) {
        switch (type & UsbConstants.USB_ENDPOINT_XFERTYPE_MASK) {
            case UsbConstants.USB_ENDPOINT_XFER_BULK:
                return "bulk";
            case UsbConstants.USB_ENDPOINT_XFER_INT:
                return "interrupt";
            case UsbConstants.USB_ENDPOINT_XFER_ISOC:
                return "isochronous";
            default:
                return "control";
        }
    }

    private String describeLabel(UsbDevice d) {
        String name = safeProductName(d);
        String serial = safeSerial(d);
        StringBuilder sb = new StringBuilder();
        sb.append(name != null && !name.isEmpty() ? name : "USB device");
        sb.append(" (");
        sb.append(String.format("%04x:%04x", d.getVendorId(), d.getProductId()));
        if (serial != null && !serial.isEmpty()) sb.append(", ").append(serial);
        sb.append(")");
        return sb.toString();
    }

    private static String safeSerial(UsbDevice d) {
        try {
            return d.getSerialNumber();
        } catch (SecurityException e) {
            return null;
        }
    }

    private static String safeProductName(UsbDevice d) {
        try {
            return d.getProductName();
        } catch (SecurityException e) {
            return null;
        }
    }

    private static String safeManufacturerName(UsbDevice d) {
        try {
            return d.getManufacturerName();
        } catch (SecurityException e) {
            return null;
        }
    }

    // ---- per-device session ----

    private static final class PendingRead {

        final PluginCall call;
        final int endpointNumber;
        final int length;
        volatile boolean cancelled = false;
        /** Guarded by Session.readLock. */
        boolean done = false;

        PendingRead(PluginCall call, int endpointNumber, int length) {
            this.call = call;
            this.endpointNumber = endpointNumber;
            this.length = length;
        }
    }

    private final class Session {

        final String key;
        final UsbDevice device;
        volatile UsbDeviceConnection connection;
        final Map<Integer, UsbInterface> claimed = new ConcurrentHashMap<>();
        final Map<Integer, UsbEndpoint> inEndpoints = new ConcurrentHashMap<>();
        final Map<Integer, UsbEndpoint> outEndpoints = new ConcurrentHashMap<>();
        final ExecutorService readExec = Executors.newSingleThreadExecutor();
        final ExecutorService writeExec = Executors.newSingleThreadExecutor();
        final Object readLock = new Object();
        PendingRead pendingRead;
        volatile boolean closed = false;
        volatile boolean detached = false;

        Session(String key, UsbDevice device, UsbDeviceConnection connection) {
            this.key = key;
            this.device = device;
            this.connection = connection;
        }

        void submitRead(PluginCall call, int endpointNumber, int length) {
            PluginCall superseded = null;
            PendingRead pr = new PendingRead(call, endpointNumber, length);
            synchronized (readLock) {
                if (pendingRead != null && !pendingRead.done) {
                    pendingRead.done = true;
                    pendingRead.cancelled = true;
                    superseded = pendingRead.call;
                }
                pendingRead = pr;
            }
            if (superseded != null) resolveTransfer(superseded, "cancelled", null);
            try {
                readExec.execute(() -> runRead(pr));
            } catch (RuntimeException e) {
                resolveTransfer(call, "disconnect", null);
            }
        }

        private void runRead(PendingRead pr) {
            synchronized (readLock) {
                if (pr.done || pendingRead != pr) return;
            }
            UsbEndpoint ep = inEndpoints.get(pr.endpointNumber);
            UsbDeviceConnection conn = connection;
            if (ep == null || conn == null) {
                finishRead(pr, "error");
                return;
            }
            byte[] buf = new byte[pr.length];
            while (!pr.cancelled && !closed && !detached) {
                int n;
                try {
                    n = conn.bulkTransfer(ep, buf, pr.length, READ_SLICE_MS);
                } catch (Exception e) {
                    finishRead(pr, "error");
                    return;
                }
                if (n > 0) {
                    byte[] data = Arrays.copyOf(buf, n);
                    PendingRead target = null;
                    synchronized (readLock) {
                        if (!pr.cancelled && !pr.done && pendingRead == pr) {
                            pr.done = true;
                            target = pr;
                        } else if (pendingRead != null && !pendingRead.done) {
                            // A superseded read can still receive the frame the
                            // newer read is waiting for; hand it over rather than
                            // dropping it (this is the fwup resetFwupRead case).
                            pendingRead.done = true;
                            target = pendingRead;
                        }
                    }
                    if (target != null) resolveTransfer(target.call, "ok", data);
                    return;
                }
            }
            finishRead(pr, (closed || detached) ? "disconnect" : "cancelled");
        }

        private void finishRead(PendingRead pr, String status) {
            boolean resolve;
            synchronized (readLock) {
                resolve = !pr.done;
                pr.done = true;
            }
            if (resolve) resolveTransfer(pr.call, status, null);
        }

        void shutdown() {
            closed = true;
            PluginCall cancel = null;
            synchronized (readLock) {
                if (pendingRead != null && !pendingRead.done) {
                    pendingRead.done = true;
                    pendingRead.cancelled = true;
                    cancel = pendingRead.call;
                }
                pendingRead = null;
            }
            if (cancel != null) resolveTransfer(cancel, "disconnect", null);
            readExec.shutdown();
            writeExec.shutdown();
            UsbDeviceConnection conn = connection;
            connection = null;
            if (conn != null) {
                for (UsbInterface itf : claimed.values()) {
                    try {
                        conn.releaseInterface(itf);
                    } catch (Exception ignored) {
                        // Device already gone; closing the fd is what matters.
                    }
                }
                try {
                    conn.close();
                } catch (Exception ignored) {
                    // Nothing left to clean up.
                }
            }
            claimed.clear();
            inEndpoints.clear();
            outEndpoints.clear();
        }
    }
}
