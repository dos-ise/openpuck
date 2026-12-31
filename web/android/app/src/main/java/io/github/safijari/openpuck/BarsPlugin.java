package io.github.safijari.openpuck;

import android.content.res.Configuration;
import android.graphics.Color;
import android.os.Build;
import android.view.View;
import android.view.Window;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Paints the status and navigation bars in the panel's own theme colour.
 *
 * <p>Capacitor's SystemBars plugin only takes a static DARK/LIGHT style and
 * fills the window background from the AppCompat DayNight theme, which follows
 * the system day mode rather than the panel's theme toggle. Below API 35 the
 * WebView does not draw under the bars, so the window background is what the
 * user sees there; on API 35+ the bars are transparent and the WebView's own
 * chrome covers them, so only the icon appearance matters.
 *
 * <p>SystemBars re-applies its own style on every configuration change (for
 * example rotating the device), so this plugin re-applies its last request
 * afterwards.
 */
@CapacitorPlugin(name = "Bars")
public class BarsPlugin extends Plugin {

    private static String lastColor = null;
    private static Boolean lastLightIcons = null;

    @PluginMethod
    public void setBars(PluginCall call) {
        String color = call.getString("color", "#10131d");
        boolean lightIcons = Boolean.TRUE.equals(call.getBoolean("lightIcons", false));
        int parsed;
        try {
            parsed = Color.parseColor(color);
        } catch (IllegalArgumentException e) {
            call.reject("invalid colour: " + color);
            return;
        }
        lastColor = color;
        lastLightIcons = lightIcons;
        getActivity().runOnUiThread(() -> apply(parsed, lightIcons));
        call.resolve();
    }

    private void apply(int color, boolean lightIcons) {
        Window window = getActivity().getWindow();
        View decor = window.getDecorView();

        window.addFlags(android.view.WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
        window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS);
        window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_TRANSLUCENT_NAVIGATION);

        // Ignored on API 35+, where the bars are always transparent and the
        // WebView's chrome shows through; still what pre-35 devices render.
        window.setStatusBarColor(color);
        window.setNavigationBarColor(color);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.setNavigationBarDividerColor(color);
        }

        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decor);
        controller.setAppearanceLightStatusBars(lightIcons);
        controller.setAppearanceLightNavigationBars(lightIcons);

        decor.setBackgroundColor(color);
    }

    @Override
    protected void handleOnConfigurationChanged(Configuration newConfig) {
        String color = lastColor;
        Boolean lightIcons = lastLightIcons;
        if (color == null || lightIcons == null) return;
        int parsed = Color.parseColor(color);
        boolean light = lightIcons;
        // Posted so it runs after SystemBars' own configuration handler, which
        // runs synchronously during the same dispatch.
        getActivity().getWindow().getDecorView().post(() -> apply(parsed, light));
    }
}
