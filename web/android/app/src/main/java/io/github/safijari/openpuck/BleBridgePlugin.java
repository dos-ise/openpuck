package io.github.safijari.openpuck;

import android.Manifest;
import android.app.AlertDialog;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattDescriptor;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanFilter;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelUuid;
import android.util.Base64;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import org.json.JSONObject;

/**
 * Backs the Web Bluetooth shim in {@code src/lib/native/bluetooth.ts} with
 * Android's BluetoothLeScanner/BluetoothGatt. The JS side owns all Web
 * Bluetooth semantics; this plugin scans for a filtered device, keeps one
 * GATT connection per device, serialises GATT operations (Android allows one
 * outstanding request at a time) and pushes characteristic notifications.
 */
@CapacitorPlugin(
    name = "BleBridge",
    permissions = {
        @Permission(
            alias = "bluetooth",
            strings = { Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT }
        ),
    }
)
public class BleBridgePlugin extends Plugin {

    private static final UUID CCCD = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb");

    private static final long SCAN_TIMEOUT_MS = 5000;
    private static final int GATT_OP_TIMEOUT_MS = 3000;
    private static final int CONNECT_TIMEOUT_MS = 10000;

    private final Map<String, Session> sessions = new ConcurrentHashMap<>();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Map<PluginCall, Runnable> permissionRetries = new ConcurrentHashMap<>();
    private volatile PluginCall pendingPickerCall;

    private BluetoothManager bluetoothManager() {
        return (BluetoothManager) getContext().getSystemService(Context.BLUETOOTH_SERVICE);
    }

    private BluetoothAdapter adapter() {
        BluetoothManager m = bluetoothManager();
        return m == null ? null : m.getAdapter();
    }

    @Override
    protected void handleOnDestroy() {
        for (Session s : new ArrayList<>(sessions.values())) s.close();
        sessions.clear();
        permissionRetries.clear();
        PluginCall picker = pendingPickerCall;
        pendingPickerCall = null;
        if (picker != null) picker.reject("No device selected");
        super.handleOnDestroy();
    }

    // ---- permissions and adapter checks ----

    private boolean bluetoothGranted() {
        // BLUETOOTH_SCAN/CONNECT are runtime permissions only from API 31;
        // before that the legacy permissions are granted at install time and
        // checking the new names would always report denied.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true;
        return getPermissionState("bluetooth") == PermissionState.GRANTED;
    }

    private boolean ensureBluetooth(PluginCall call, Runnable action) {
        if (!getContext().getPackageManager().hasSystemFeature(PackageManager.FEATURE_BLUETOOTH_LE)) {
            call.reject("this device has no Bluetooth LE");
            return false;
        }
        BluetoothAdapter a = adapter();
        if (a == null) {
            call.reject("Bluetooth is not available");
            return false;
        }
        if (!bluetoothGranted()) {
            permissionRetries.put(call, action);
            requestPermissionForAlias("bluetooth", call, "onBluetoothPermission");
            return false;
        }
        return runWithAdapter(call, a, action);
    }

    private boolean runWithAdapter(PluginCall call, BluetoothAdapter a, Runnable action) {
        if (!a.isEnabled()) {
            call.reject("Bluetooth is turned off — enable it and try again");
            return false;
        }
        action.run();
        return true;
    }

    @PermissionCallback
    private void onBluetoothPermission(PluginCall call) {
        Runnable action = permissionRetries.remove(call);
        if (!bluetoothGranted()) {
            call.reject("Bluetooth permission denied");
            return;
        }
        BluetoothAdapter a = adapter();
        if (a == null) {
            call.reject("Bluetooth is not available");
            return;
        }
        if (action == null) {
            call.resolve();
            return;
        }
        runWithAdapter(call, a, action);
    }

    // ---- device discovery ----

    @PluginMethod
    public void requestDevice(PluginCall call) {
        ensureBluetooth(call, () -> startScan(call));
    }

    private void startScan(PluginCall call) {
        BluetoothAdapter a = adapter();
        BluetoothLeScanner scanner = a == null ? null : a.getBluetoothLeScanner();
        if (scanner == null) {
            call.reject("Bluetooth scanner unavailable");
            return;
        }
        List<ScanFilter> filters = new ArrayList<>();
        JSArray requested = call.getArray("filters");
        if (requested != null) {
            for (int i = 0; i < requested.length(); i++) {
                JSONObject f = requested.optJSONObject(i);
                if (f == null) continue;
                JSONArray services = f.optJSONArray("services");
                if (services == null) continue;
                for (int j = 0; j < services.length(); j++) {
                    String uuid = services.optString(j, null);
                    if (uuid == null || uuid.isEmpty()) continue;
                    try {
                        filters.add(
                            new ScanFilter.Builder().setServiceUuid(ParcelUuid.fromString(uuid)).build()
                        );
                    } catch (IllegalArgumentException ignored) {
                        // A malformed UUID cannot match anything.
                    }
                }
            }
        }
        ScanSettings settings = new ScanSettings.Builder()
            .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
            .build();

        final Map<String, BluetoothDevice> found = new LinkedHashMap<>();
        final boolean[] settled = { false };
        final ScanCallback[] holder = new ScanCallback[1];
        ScanCallback callback = new ScanCallback() {
            @Override
            public void onScanResult(int callbackType, ScanResult result) {
                BluetoothDevice d = result.getDevice();
                if (d == null || d.getAddress() == null || settled[0]) return;
                found.putIfAbsent(d.getAddress(), d);
                if (found.size() < 2) return;
                // A second candidate means the user has to choose. Stop here:
                // Android's ScanFilter matches advertised service UUIDs, which
                // are 128-bit, so the list is already the filtered set.
                settle(call, scanner, holder[0], settled, found, true);
            }

            @Override
            public void onScanFailed(int errorCode) {
                if (settled[0]) return;
                settled[0] = true;
                call.reject("Bluetooth scan failed (" + errorCode + ")");
            }
        };
        holder[0] = callback;
        try {
            scanner.startScan(filters, settings, callback);
        } catch (SecurityException e) {
            call.reject("Bluetooth permission denied");
            return;
        }
        mainHandler.postDelayed(
            () -> {
                if (settled[0]) return;
                if (found.isEmpty()) {
                    settled[0] = true;
                    stopScan(scanner, callback);
                    call.reject("No compatible Bluetooth device found — enable the puck's Bluetooth console first");
                    return;
                }
                settle(call, scanner, callback, settled, found, found.size() > 1);
            },
            SCAN_TIMEOUT_MS
        );
    }

    private void settle(
        PluginCall call,
        BluetoothLeScanner scanner,
        ScanCallback callback,
        boolean[] settled,
        Map<String, BluetoothDevice> found,
        boolean pick
    ) {
        if (settled[0]) return;
        settled[0] = true;
        stopScan(scanner, callback);
        if (!pick) {
            resolveDevice(call, found.values().iterator().next());
            return;
        }
        showDevicePicker(call, new ArrayList<>(found.values()));
    }

    private void showDevicePicker(PluginCall call, List<BluetoothDevice> devices) {
        String[] labels = new String[devices.size()];
        for (int i = 0; i < devices.size(); i++) labels[i] = describeLabel(devices.get(i));

        final boolean[] settled = { false };
        pendingPickerCall = call;
        Runnable cancel = () -> {
            if (!settled[0]) {
                settled[0] = true;
                if (pendingPickerCall == call) pendingPickerCall = null;
                call.reject("No device selected");
            }
        };
        mainHandler.post(() -> {
            if (settled[0]) return;
            try {
                new AlertDialog.Builder(getActivity())
                    .setTitle("Select Bluetooth device")
                    .setItems(
                        labels,
                        (d, which) -> {
                            if (settled[0]) return;
                            settled[0] = true;
                            if (pendingPickerCall == call) pendingPickerCall = null;
                            resolveDevice(call, devices.get(which));
                        }
                    )
                    .setNegativeButton("Cancel", (d, which) -> cancel.run())
                    .setOnCancelListener(d -> cancel.run())
                    .show();
            } catch (Exception e) {
                cancel.run();
            }
        });
    }

    private void stopScan(BluetoothLeScanner scanner, ScanCallback callback) {
        if (scanner == null || callback == null) return;
        try {
            scanner.stopScan(callback);
        } catch (Exception ignored) {
            // Scan already stopped or adapter turned off.
        }
    }

    private void resolveDevice(PluginCall call, BluetoothDevice device) {
        JSObject res = new JSObject();
        res.put("device", describeDevice(device));
        call.resolve(res);
    }

    private JSObject describeDevice(BluetoothDevice d) {
        JSObject o = new JSObject();
        o.put("deviceId", d.getAddress());
        o.put("name", safeName(d));
        return o;
    }

    private String describeLabel(BluetoothDevice d) {
        String name = safeName(d);
        return (name != null && !name.isEmpty() ? name : "Bluetooth device") + " (" + d.getAddress() + ")";
    }

    private static String safeName(BluetoothDevice d) {
        try {
            return d.getName();
        } catch (SecurityException e) {
            return null;
        }
    }

    // ---- connection ----

    @PluginMethod
    public void connect(PluginCall call) {
        ensureBluetooth(call, () -> doConnect(call));
    }

    private void doConnect(PluginCall call) {
        String deviceId = call.getString("deviceId");
        if (deviceId == null) {
            call.reject("deviceId is required");
            return;
        }
        BluetoothAdapter a = adapter();
        if (a == null) {
            call.reject("Bluetooth is not available");
            return;
        }
        BluetoothDevice device;
        try {
            device = a.getRemoteDevice(deviceId);
        } catch (IllegalArgumentException e) {
            call.reject("invalid device address " + deviceId);
            return;
        }
        Session previous = sessions.remove(deviceId);
        if (previous != null) previous.close();

        Session session = new Session(deviceId, device);
        sessions.put(deviceId, session);
        session.pendingConnect = call;
        try {
            session.gatt = device.connectGatt(getContext(), false, session, BluetoothDevice.TRANSPORT_LE);
        } catch (SecurityException e) {
            sessions.remove(deviceId);
            call.reject("Bluetooth permission denied");
            return;
        }
        if (session.gatt == null) {
            sessions.remove(deviceId);
            call.reject("connectGatt failed");
            return;
        }
        mainHandler.postDelayed(session::timeoutConnect, CONNECT_TIMEOUT_MS);
    }

    @PluginMethod
    public void disconnect(PluginCall call) {
        String deviceId = call.getString("deviceId");
        if (deviceId == null) {
            call.reject("deviceId is required");
            return;
        }
        Session s = sessions.remove(deviceId);
        if (s != null) s.close();
        call.resolve();
    }

    // ---- GATT operations ----

    @PluginMethod
    public void startNotifications(PluginCall call) {
        Session s = session(call, call.getString("deviceId"));
        if (s == null) return;
        String serviceUuid = call.getString("serviceUuid");
        String charUuid = call.getString("characteristicUuid");
        BluetoothGattCharacteristic ch = findCharacteristic(s, call, serviceUuid, charUuid);
        if (ch == null) return;
        s.enqueue(new GattOp(call, "startNotifications") {
            @Override
            void run(BluetoothGatt gatt) {
                try {
                    if (!gatt.setCharacteristicNotification(ch, true)) {
                        fail("could not enable notifications");
                        return;
                    }
                    BluetoothGattDescriptor cccd = ch.getDescriptor(CCCD);
                    if (cccd == null) {
                        // Firmware always carries the CCCD, but a local notify
                        // enable is still worth reporting as success.
                        succeed();
                        return;
                    }
                    boolean ok = writeDescriptor(gatt, cccd, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE);
                    if (!ok) fail("writing CCCD failed");
                } catch (Exception e) {
                    fail("startNotifications failed: " + e.getMessage());
                }
            }
        });
    }

    @PluginMethod
    public void write(PluginCall call) {
        Session s = session(call, call.getString("deviceId"));
        if (s == null) return;
        String serviceUuid = call.getString("serviceUuid");
        String charUuid = call.getString("characteristicUuid");
        BluetoothGattCharacteristic ch = findCharacteristic(s, call, serviceUuid, charUuid);
        if (ch == null) return;
        byte[] data;
        try {
            String encoded = call.getString("data", "");
            data = Base64.decode(encoded == null ? "" : encoded, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            call.reject("invalid base64 data");
            return;
        }
        s.enqueue(new GattOp(call, "write") {
            @Override
            void run(BluetoothGatt gatt) {
                try {
                    boolean ok = writeCharacteristic(gatt, ch, data);
                    if (!ok) fail("writing characteristic failed");
                } catch (Exception e) {
                    fail("write failed: " + e.getMessage());
                }
            }
        });
    }

    @SuppressWarnings("deprecation")
    private static boolean writeDescriptor(BluetoothGatt gatt, BluetoothGattDescriptor d, byte[] value) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return gatt.writeDescriptor(d, value) == BluetoothGatt.GATT_SUCCESS;
        }
        d.setValue(value);
        return gatt.writeDescriptor(d);
    }

    @SuppressWarnings("deprecation")
    private static boolean writeCharacteristic(BluetoothGatt gatt, BluetoothGattCharacteristic ch, byte[] data) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return (
                gatt.writeCharacteristic(ch, data, BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT) ==
                BluetoothGatt.GATT_SUCCESS
            );
        }
        ch.setWriteType(BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT);
        ch.setValue(data);
        return gatt.writeCharacteristic(ch);
    }

    private Session session(PluginCall call, String deviceId) {
        if (deviceId == null) {
            call.reject("deviceId is required");
            return null;
        }
        Session s = sessions.get(deviceId);
        if (s == null || s.gatt == null) {
            call.reject("device not connected");
            return null;
        }
        return s;
    }

    private BluetoothGattCharacteristic findCharacteristic(
        Session s,
        PluginCall call,
        String serviceUuid,
        String charUuid
    ) {
        if (serviceUuid == null || charUuid == null) {
            call.reject("serviceUuid and characteristicUuid are required");
            return null;
        }
        try {
            BluetoothGattService svc = s.gatt.getService(UUID.fromString(serviceUuid));
            if (svc == null) {
                call.reject("service " + serviceUuid + " not found");
                return null;
            }
            BluetoothGattCharacteristic ch = svc.getCharacteristic(UUID.fromString(charUuid));
            if (ch == null) {
                call.reject("characteristic " + charUuid + " not found");
                return null;
            }
            return ch;
        } catch (IllegalArgumentException e) {
            call.reject("invalid UUID");
            return null;
        }
    }

    private void emitNotification(String deviceId, BluetoothGattCharacteristic ch, byte[] value) {
        JSObject payload = new JSObject();
        payload.put("deviceId", deviceId);
        payload.put("serviceUuid", ch.getService().getUuid().toString());
        payload.put("characteristicUuid", ch.getUuid().toString());
        payload.put("data", Base64.encodeToString(value, Base64.NO_WRAP));
        notifyListeners("characteristicValue", payload);
    }

    private void emitDisconnected(String deviceId) {
        JSObject payload = new JSObject();
        payload.put("deviceId", deviceId);
        notifyListeners("disconnected", payload);
    }

    // ---- per-device session ----

    private abstract class GattOp {

        final PluginCall call;
        final String name;

        GattOp(PluginCall call, String name) {
            this.call = call;
            this.name = name;
        }

        abstract void run(BluetoothGatt gatt);

        void succeed() {
            call.resolve();
        }

        void fail(String message) {
            call.reject(message);
        }
    }

    private final class Session extends BluetoothGattCallback {

        final String deviceId;
        final BluetoothDevice device;
        volatile BluetoothGatt gatt;
        volatile PluginCall pendingConnect;
        private final Deque<GattOp> queue = new ArrayDeque<>();
        private GattOp current;
        private volatile boolean closed = false;

        Session(String deviceId, BluetoothDevice device) {
            this.deviceId = deviceId;
            this.device = device;
        }

        synchronized void enqueue(GattOp op) {
            queue.addLast(op);
            pump();
        }

        private synchronized void pump() {
            if (current != null || closed) return;
            current = queue.pollFirst();
            if (current == null) return;
            BluetoothGatt g = gatt;
            if (g == null) {
                GattOp op = current;
                current = null;
                op.fail("device not connected");
                pump();
                return;
            }
            final GattOp op = current;
            mainHandler.postDelayed(() -> completeCurrent(op, "Bluetooth operation timed out"), GATT_OP_TIMEOUT_MS);
            try {
                op.run(g);
            } catch (Exception e) {
                completeCurrent(op, op.name + " failed: " + e.getMessage());
            }
        }

        synchronized void completeCurrent(GattOp op, String error) {
            if (current != op) return;
            current = null;
            if (error == null) op.succeed();
            else op.fail(error);
            pump();
        }

        void timeoutConnect() {
            if (pendingConnect == null || closed) return;
            failConnect("Bluetooth connect timed out");
        }

        void failConnect(String message) {
            PluginCall c = pendingConnect;
            pendingConnect = null;
            if (c != null) c.reject(message);
            close();
            sessions.remove(deviceId, this);
        }

        @Override
        public void onConnectionStateChange(BluetoothGatt g, int status, int newState) {
            if (closed) return;
            if (newState == BluetoothProfile.STATE_CONNECTED) {
                try {
                    g.discoverServices();
                } catch (SecurityException e) {
                    failConnect("Bluetooth permission denied");
                }
                return;
            }
            if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                PluginCall c = pendingConnect;
                pendingConnect = null;
                if (c != null) c.reject("Bluetooth connect failed (status " + status + ")");
                close();
                sessions.remove(deviceId, this);
                emitDisconnected(deviceId);
            }
        }

        @Override
        public void onServicesDiscovered(BluetoothGatt g, int status) {
            if (closed) return;
            if (status != BluetoothGatt.GATT_SUCCESS) {
                failConnect("service discovery failed (status " + status + ")");
                return;
            }
            PluginCall c = pendingConnect;
            pendingConnect = null;
            if (c != null) {
                JSObject res = new JSObject();
                res.put("deviceId", deviceId);
                c.resolve(res);
            }
        }

        @Override
        public void onDescriptorWrite(BluetoothGatt g, BluetoothGattDescriptor descriptor, int status) {
            GattOp op = current;
            if (op == null) return;
            completeCurrent(op, status == BluetoothGatt.GATT_SUCCESS ? null : "CCCD write failed (status " + status + ")");
        }

        @Override
        public void onCharacteristicWrite(BluetoothGatt g, BluetoothGattCharacteristic ch, int status) {
            GattOp op = current;
            if (op == null) return;
            completeCurrent(op, status == BluetoothGatt.GATT_SUCCESS ? null : "write failed (status " + status + ")");
        }

        @Override
        public void onCharacteristicChanged(BluetoothGatt g, BluetoothGattCharacteristic ch, byte[] value) {
            if (closed) return;
            emitNotification(deviceId, ch, value);
        }

        @Override
        @SuppressWarnings("deprecation")
        public void onCharacteristicChanged(BluetoothGatt g, BluetoothGattCharacteristic ch) {
            if (closed) return;
            emitNotification(deviceId, ch, ch.getValue());
        }

        void close() {
            closed = true;
            PluginCall connecting = pendingConnect;
            pendingConnect = null;
            if (connecting != null) connecting.reject("device disconnected");
            List<GattOp> pending;
            synchronized (this) {
                pending = new ArrayList<>(queue);
                queue.clear();
                if (current != null) pending.add(0, current);
                current = null;
            }
            for (GattOp op : pending) op.fail("device disconnected");
            BluetoothGatt g = gatt;
            gatt = null;
            if (g != null) {
                try {
                    g.disconnect();
                } catch (Exception ignored) {
                    // Already gone.
                }
                try {
                    g.close();
                } catch (Exception ignored) {
                    // Nothing left to clean up.
                }
            }
        }
    }
}
