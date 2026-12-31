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
 * Backs the WebHID shim in {@code src/lib/native/hid.ts} with Android's
 * UsbManager. WebHID has no public Android API, so this plugin speaks the HID
 * class control requests (GET_REPORT/SET_REPORT for feature reports) and reads
 * each interface's report descriptor to expose its top-level collections.
 *
 * <p>One HIDDevice is one USB HID interface, the same granularity Chrome's
 * chooser returns; the JS side groups interfaces back into a physical device.
 * Capacitor runs every plugin method on a single shared task thread, so
 * descriptor reads and transfers are handed off to executors.
 */
@CapacitorPlugin(name = "HidBridge")
public class HidBridgePlugin extends Plugin {

    private static final String ACTION_USB_PERMISSION = "io.github.safijari.openpuck.HID_PERMISSION";
    private static final String EXTRA_PERMISSION_REQUEST_CODE = "permissionRequestCode";

    // The firmware caps feature reports at 64 bytes (report id byte + 63).
    private static final int FEATURE_REPORT_LENGTH = 64;
    // Short: the JS poller gives each GET 300 ms and retries, and a stalled
    // transfer returns immediately anyway — this only bounds a lost reply.
    private static final int CONTROL_TIMEOUT_MS = 1000;
    private static final int DESCRIPTOR_MAX_LENGTH = 4096;
    private static final int FIRST_PERMISSION_REQUEST_CODE = 2000;

    private static final int HID_REQ_GET_REPORT = 0x01;
    private static final int HID_REQ_SET_REPORT = 0x09;
    private static final int HID_REPORT_TYPE_FEATURE = 0x03;
    private static final int HID_DESC_TYPE_REPORT = 0x22;

    private final Map<String, Session> sessions = new ConcurrentHashMap<>();
    private final Map<String, List<HidCollection>> descriptorCache = new ConcurrentHashMap<>();
    private final Map<Integer, PluginCall> permissionCalls = new ConcurrentHashMap<>();
    private final ExecutorService ioExec = Executors.newCachedThreadPool();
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
                    emitConnect(device);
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
        // A device attached before the receiver existed arrives as the sticky
        // intent rather than through onReceive.
        if (sticky != null && UsbManager.ACTION_USB_DEVICE_ATTACHED.equals(sticky.getAction())) {
            UsbDevice device = getUsbDeviceExtra(sticky);
            if (device != null && usbManager().hasPermission(device)) {
                emitConnect(device);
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
            call.reject("HID permission request cancelled");
        }
        permissionCalls.clear();
        ioExec.shutdown();
        super.handleOnDestroy();
    }

    // ---- device discovery and permissions ----

    @PluginMethod
    public void getDevices(PluginCall call) {
        ioExec.execute(() -> {
            try {
                UsbManager manager = usbManager();
                JSArray devices = new JSArray();
                for (UsbDevice d : manager.getDeviceList().values()) {
                    // WebHID only exposes devices the origin was granted; on
                    // Android that grant lasts for the current attachment.
                    if (manager.hasPermission(d)) putHidDevices(devices, d);
                }
                JSObject res = new JSObject();
                res.put("devices", devices);
                call.resolve(res);
            } catch (Exception e) {
                call.reject("getDevices failed: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void requestDevice(PluginCall call) {
        ioExec.execute(() -> {
            try {
                JSArray filters = call.getArray("filters");
                List<UsbDevice> matches = new ArrayList<>();
                for (UsbDevice d : usbManager().getDeviceList().values()) {
                    if (!hidInterfaces(d).isEmpty() && matchesFilters(d, filters)) matches.add(d);
                }
                if (matches.isEmpty()) {
                    call.reject(
                        "No compatible HID device found — plug the puck in (Steam mode) and try again"
                    );
                    return;
                }
                // One candidate skips the list and goes straight to Android's
                // permission prompt.
                if (matches.size() == 1) {
                    requestPermissionForDevice(call, matches.get(0));
                    return;
                }
                showDevicePicker(call, matches);
            } catch (Exception e) {
                call.reject("requestDevice failed: " + e.getMessage());
            }
        });
    }

    private void showDevicePicker(PluginCall call, List<UsbDevice> matches) {
        String[] labels = new String[matches.size()];
        for (int i = 0; i < matches.size(); i++) labels[i] = describeLabel(matches.get(i));
        getActivity()
            .runOnUiThread(() -> {
                final boolean[] settled = { false };
                new AlertDialog.Builder(getActivity())
                    .setTitle("Select HID device")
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
                resolveDevices(call, device);
                return;
            }
            int requestCode;
            synchronized (this) {
                requestCode = nextPermissionRequestCode++;
            }
            Intent intent = new Intent(ACTION_USB_PERMISSION);
            // targetSdk 36 rejects mutable PendingIntents without an explicit
            // package, and UsbManager needs mutability to fill in EXTRA_DEVICE
            // and EXTRA_PERMISSION_GRANTED.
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
        if (!granted || device == null) {
            call.reject("Permission denied");
            return;
        }
        ioExec.execute(() -> resolveDevices(call, device));
    }

    private void resolveDevices(PluginCall call, UsbDevice device) {
        try {
            JSArray devices = new JSArray();
            putHidDevices(devices, device);
            JSObject res = new JSObject();
            res.put("devices", devices);
            call.resolve(res);
        } catch (Exception e) {
            call.reject("requestDevice failed: " + e.getMessage());
        }
    }

    private void emitConnect(UsbDevice device) {
        ioExec.execute(() -> {
            try {
                for (UsbInterface itf : hidInterfaces(device)) {
                    emitEvent("connect", describeHidInterface(device, itf));
                }
            } catch (Exception ignored) {
                // Device vanished between the broadcast and the enumeration.
            }
        });
    }

    private void handleDetached(UsbDevice device) {
        String prefix = device.getDeviceName() + "#";
        for (String key : new ArrayList<>(sessions.keySet())) {
            if (!key.startsWith(prefix)) continue;
            Session s = sessions.remove(key);
            if (s != null) {
                s.detached = true;
                s.shutdown();
            }
        }
        for (String key : new ArrayList<>(descriptorCache.keySet())) {
            if (key.startsWith(prefix)) descriptorCache.remove(key);
        }
        // The device is already gone from getDeviceList(), so rebuild the
        // event payload from the detached device's own descriptors.
        for (UsbInterface itf : hidInterfaces(device)) {
            emitEvent("disconnect", describeHidInterface(device, itf));
        }
    }

    private void emitEvent(String type, JSObject device) {
        JSObject payload = new JSObject();
        payload.put("type", type);
        payload.put("device", device);
        notifyListeners("hidEvent", payload);
    }

    // ---- open / close ----

    @PluginMethod
    public void open(PluginCall call) {
        String key = call.getString("deviceId");
        if (key == null) {
            call.reject("deviceId is required");
            return;
        }
        String deviceName = deviceNameOf(key);
        int ifaceNum = interfaceNumberOf(key);
        try {
            UsbDevice device = findDevice(deviceName);
            if (device == null) {
                call.reject("HID device disconnected");
                return;
            }
            UsbManager manager = usbManager();
            if (!manager.hasPermission(device)) {
                call.reject("Permission denied");
                return;
            }
            UsbInterface itf = findHidInterface(device, ifaceNum);
            if (itf == null) {
                call.reject("HID interface " + ifaceNum + " not found");
                return;
            }
            Session previous = sessions.remove(key);
            if (previous != null) previous.shutdown();
            UsbDeviceConnection conn = manager.openDevice(device);
            if (conn == null) {
                call.reject("openDevice failed — device busy or permission denied");
                return;
            }
            // force=true detaches the kernel HID driver, which would otherwise
            // reject the claim and the class control transfers.
            if (!conn.claimInterface(itf, true)) {
                try {
                    conn.close();
                } catch (Exception ignored) {
                    // Nothing else to release.
                }
                call.reject("claimInterface(" + ifaceNum + ") failed — device busy or kernel driver refused");
                return;
            }
            sessions.put(key, new Session(key, device, itf, conn));
            call.resolve();
        } catch (Exception e) {
            call.reject("open failed: " + e.getMessage());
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

    // ---- feature reports ----

    @PluginMethod
    public void sendFeatureReport(PluginCall call) {
        Session s = session(call, call.getString("deviceId"));
        if (s == null) return;
        int reportId = intOr(call.getInt("reportId", 0), 0);
        byte[] data;
        try {
            String encoded = call.getString("data", "");
            data = Base64.decode(encoded == null ? "" : encoded, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            call.reject("invalid base64 data");
            return;
        }
        s.submit(() -> {
            UsbDeviceConnection conn = s.connection;
            if (conn == null) {
                rejectDisconnected(call);
                return;
            }
            try {
                int n = conn.controlTransfer(
                    UsbConstants.USB_DIR_OUT | UsbConstants.USB_TYPE_CLASS | 0x01,
                    HID_REQ_SET_REPORT,
                    (HID_REPORT_TYPE_FEATURE << 8) | reportId,
                    s.itf.getId(),
                    data,
                    data.length,
                    CONTROL_TIMEOUT_MS
                );
                if (n < 0) {
                    if (s.detached) rejectDisconnected(call);
                    else call.reject("SET_REPORT failed");
                    return;
                }
                call.resolve();
            } catch (Exception e) {
                if (s.detached) rejectDisconnected(call);
                else call.reject("sendFeatureReport failed: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void receiveFeatureReport(PluginCall call) {
        Session s = session(call, call.getString("deviceId"));
        if (s == null) return;
        int reportId = intOr(call.getInt("reportId", 0), 0);
        s.submit(() -> {
            UsbDeviceConnection conn = s.connection;
            if (conn == null) {
                rejectDisconnected(call);
                return;
            }
            byte[] buf = new byte[FEATURE_REPORT_LENGTH];
            try {
                int n = conn.controlTransfer(
                    UsbConstants.USB_DIR_IN | UsbConstants.USB_TYPE_CLASS | 0x01,
                    HID_REQ_GET_REPORT,
                    (HID_REPORT_TYPE_FEATURE << 8) | reportId,
                    s.itf.getId(),
                    buf,
                    buf.length,
                    CONTROL_TIMEOUT_MS
                );
                if (n <= 0) {
                    // A stalled GET is the firmware's "not ready" answer; the
                    // JS poller keeps polling, so this must stay a plain error
                    // (a disconnect-flavoured one would drop the device).
                    if (s.detached) rejectDisconnected(call);
                    else call.reject("GET_REPORT failed");
                    return;
                }
                JSObject res = new JSObject();
                res.put("data", Base64.encodeToString(Arrays.copyOf(buf, n), Base64.NO_WRAP));
                call.resolve(res);
            } catch (Exception e) {
                if (s.detached) rejectDisconnected(call);
                else call.reject("receiveFeatureReport failed: " + e.getMessage());
            }
        });
    }

    // ---- helpers ----

    private Session session(PluginCall call, String key) {
        if (key == null) {
            call.reject("deviceId is required");
            return null;
        }
        Session s = sessions.get(key);
        if (s == null || s.connection == null) {
            rejectDisconnected(call);
            return null;
        }
        return s;
    }

    private static void rejectDisconnected(PluginCall call) {
        // PairState.dead() keys on "disconnect" in the message to drop a
        // device that went away.
        call.reject("HID device disconnected");
    }

    private static int intOr(Integer value, int fallback) {
        return value == null ? fallback : value;
    }

    private static String deviceKey(UsbDevice device, int interfaceNumber) {
        return device.getDeviceName() + "#" + interfaceNumber;
    }

    private static String deviceNameOf(String key) {
        int hash = key.lastIndexOf('#');
        return hash < 0 ? key : key.substring(0, hash);
    }

    private static int interfaceNumberOf(String key) {
        int hash = key.lastIndexOf('#');
        if (hash < 0 || hash + 1 >= key.length()) return -1;
        try {
            return Integer.parseInt(key.substring(hash + 1));
        } catch (NumberFormatException e) {
            return -1;
        }
    }

    @SuppressWarnings("deprecation")
    private static UsbDevice getUsbDeviceExtra(Intent intent) {
        return intent.getParcelableExtra(UsbManager.EXTRA_DEVICE);
    }

    private UsbDevice findDevice(String deviceName) {
        for (UsbDevice d : usbManager().getDeviceList().values()) {
            if (deviceName.equals(d.getDeviceName())) return d;
        }
        return null;
    }

    private static List<UsbInterface> hidInterfaces(UsbDevice device) {
        List<UsbInterface> out = new ArrayList<>();
        for (int c = 0; c < device.getConfigurationCount(); c++) {
            UsbConfiguration cfg = device.getConfiguration(c);
            for (int i = 0; i < cfg.getInterfaceCount(); i++) {
                UsbInterface itf = cfg.getInterface(i);
                if (itf.getInterfaceClass() != UsbConstants.USB_CLASS_HID) continue;
                if (itf.getAlternateSetting() != 0) continue;
                out.add(itf);
            }
        }
        return out;
    }

    private static UsbInterface findHidInterface(UsbDevice device, int interfaceNumber) {
        for (UsbInterface itf : hidInterfaces(device)) {
            if (itf.getId() == interfaceNumber) return itf;
        }
        return null;
    }

    private void putHidDevices(JSArray out, UsbDevice device) {
        for (UsbInterface itf : hidInterfaces(device)) {
            ensureDescriptor(device, itf);
            out.put(describeHidInterface(device, itf));
        }
    }

    private JSObject describeHidInterface(UsbDevice device, UsbInterface itf) {
        JSObject o = new JSObject();
        o.put("deviceId", deviceKey(device, itf.getId()));
        o.put("vendorId", device.getVendorId());
        o.put("productId", device.getProductId());
        String serial = safeSerial(device);
        o.put("serialNumber", serial == null ? "" : serial);
        o.put("productName", safeProductName(device));
        JSArray cols = new JSArray();
        List<HidCollection> list = descriptorCache.get(deviceKey(device, itf.getId()));
        if (list != null) {
            for (HidCollection c : list) {
                JSObject co = new JSObject();
                co.put("usagePage", c.usagePage);
                co.put("usage", c.usage);
                cols.put(co);
            }
        }
        o.put("collections", cols);
        return o;
    }

    private void ensureDescriptor(UsbDevice device, UsbInterface itf) {
        String key = deviceKey(device, itf.getId());
        if (descriptorCache.containsKey(key)) return;
        List<HidCollection> parsed = readReportDescriptor(device, itf);
        if (parsed != null) descriptorCache.put(key, parsed);
    }

    /**
     * Reads and parses an interface's HID report descriptor. The interface must
     * be claimed before the class control transfer: Linux's usbfs claims it
     * implicitly otherwise and fails when the kernel hid driver holds it.
     */
    private List<HidCollection> readReportDescriptor(UsbDevice device, UsbInterface itf) {
        UsbManager manager = usbManager();
        if (!manager.hasPermission(device)) return null;
        UsbDeviceConnection conn = manager.openDevice(device);
        if (conn == null) return null;
        boolean claimed = false;
        try {
            if (!conn.claimInterface(itf, true)) return null;
            claimed = true;
            byte[] buf = new byte[DESCRIPTOR_MAX_LENGTH];
            int n = conn.controlTransfer(
                UsbConstants.USB_DIR_IN | UsbConstants.USB_TYPE_STANDARD | 0x01,
                0x06, // GET_DESCRIPTOR
                HID_DESC_TYPE_REPORT << 8,
                itf.getId(),
                buf,
                buf.length,
                CONTROL_TIMEOUT_MS
            );
            if (n <= 0) return null;
            return parseCollections(buf, n);
        } catch (Exception e) {
            return null;
        } finally {
            if (claimed) {
                try {
                    conn.releaseInterface(itf);
                } catch (Exception ignored) {
                    // Closing the fd releases it anyway.
                }
            }
            try {
                conn.close();
            } catch (Exception ignored) {
                // Nothing left to clean up.
            }
        }
    }

    /** Walks the HID report descriptor and collects its top-level collections. */
    static List<HidCollection> parseCollections(byte[] desc, int length) {
        List<HidCollection> out = new ArrayList<>();
        int i = 0;
        int depth = 0;
        int usagePage = 0;
        int pendingUsage = -1;
        int pendingUsagePage = -1;
        while (i < length) {
            int prefix = desc[i] & 0xff;
            if (prefix == 0xfe) {
                // Long item: bDataSize, bLongItemTag, data.
                if (i + 2 >= length) break;
                int size = desc[i + 1] & 0xff;
                i += 3 + size;
                continue;
            }
            int sizeCode = prefix & 0x03;
            int size = sizeCode == 3 ? 4 : sizeCode;
            int type = (prefix >> 2) & 0x03;
            int tag = (prefix >> 4) & 0x0f;
            if (i + 1 + size > length) break;
            long val = 0;
            for (int k = 0; k < size; k++) {
                val |= ((long) (desc[i + 1 + k] & 0xff)) << (8 * k);
            }
            i += 1 + size;
            if (type == 1) {
                // Global item: usage page is tag 0.
                if (tag == 0) usagePage = (int) val & 0xffff;
            } else if (type == 2) {
                // Local item: usage is tag 0. A 4-byte usage carries the usage
                // page in its high half.
                if (tag == 0) {
                    if (size == 4) {
                        pendingUsage = (int) val & 0xffff;
                        pendingUsagePage = (int) (val >>> 16) & 0xffff;
                    } else if (pendingUsage < 0) {
                        pendingUsage = (int) val;
                    }
                }
            } else if (type == 0) {
                // Main item: Collection is 0xA, End Collection is 0xC.
                if (tag == 0x0a) {
                    if (depth == 0) {
                        HidCollection c = new HidCollection();
                        c.usagePage = pendingUsagePage >= 0 ? pendingUsagePage : usagePage;
                        c.usage = pendingUsage >= 0 ? pendingUsage : 0;
                        out.add(c);
                    }
                    depth++;
                } else if (tag == 0x0c) {
                    if (depth > 0) depth--;
                }
                pendingUsage = -1;
                pendingUsagePage = -1;
            }
        }
        return out;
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
        return true;
    }

    private static boolean hasValue(JSONObject o, String key) {
        return o.has(key) && !o.isNull(key);
    }

    private String describeLabel(UsbDevice d) {
        String name = safeProductName(d);
        String serial = safeSerial(d);
        StringBuilder sb = new StringBuilder();
        sb.append(name != null && !name.isEmpty() ? name : "HID device");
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

    // ---- per-interface session ----

    static final class HidCollection {

        int usagePage;
        int usage;
    }

    private final class Session {

        final String key;
        final UsbDevice device;
        final UsbInterface itf;
        volatile UsbDeviceConnection connection;
        final ExecutorService exec = Executors.newSingleThreadExecutor();
        volatile boolean closed = false;
        volatile boolean detached = false;

        Session(String key, UsbDevice device, UsbInterface itf, UsbDeviceConnection connection) {
            this.key = key;
            this.device = device;
            this.itf = itf;
            this.connection = connection;
        }

        void submit(Runnable task) {
            try {
                exec.execute(task);
            } catch (RuntimeException e) {
                // Executor shut down because the session closed.
            }
        }

        void shutdown() {
            closed = true;
            exec.shutdown();
            UsbDeviceConnection conn = connection;
            connection = null;
            if (conn != null) {
                try {
                    conn.releaseInterface(itf);
                } catch (Exception ignored) {
                    // Device already gone; closing the fd is what matters.
                }
                try {
                    conn.close();
                } catch (Exception ignored) {
                    // Nothing left to clean up.
                }
            }
        }
    }
}
