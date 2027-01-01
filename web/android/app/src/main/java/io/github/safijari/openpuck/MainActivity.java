package io.github.safijari.openpuck;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(UsbBridgePlugin.class);
        registerPlugin(BleBridgePlugin.class);
        registerPlugin(HidBridgePlugin.class);
        registerPlugin(BarsPlugin.class);
        registerPlugin(BuildInfoPlugin.class);
        registerPlugin(FileSharePlugin.class);
        super.onCreate(savedInstanceState);
    }
}
