package io.github.safijari.openpuck;

import android.content.pm.ApplicationInfo;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Reports whether the running APK is debuggable.
 *
 * <p>The web assets are identical for debug and release, so the JS layer
 * cannot tell the two apart. A debug build must stay on Google's demo ad unit:
 * live ads tapped during testing count as invalid traffic against the AdMob
 * account.
 */
@CapacitorPlugin(name = "BuildInfo")
public class BuildInfoPlugin extends Plugin {

    @PluginMethod
    public void isDebug(PluginCall call) {
        boolean debuggable =
            (getContext().getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        JSObject ret = new JSObject();
        ret.put("debug", debuggable);
        call.resolve(ret);
    }
}
