package io.github.safijari.openpuck;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(UsbBridgePlugin.class);
        super.onCreate(savedInstanceState);
    }
}
