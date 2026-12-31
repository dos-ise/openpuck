package io.github.safijari.openpuck;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Intent;
import android.net.Uri;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;

/**
 * Lets the panel's exports reach the user's storage on Android.
 *
 * <p>A WebView download from a blob URL is silently dropped, so the text is
 * written to the cache and handed to the system file picker (ACTION_CREATE_DOCUMENT),
 * which works without any storage permission and lets the user pick the
 * destination.
 */
@CapacitorPlugin(name = "FileShare")
public class FileSharePlugin extends Plugin {

    private static final String EXPORT_DIR = "exports";

    @PluginMethod
    public void save(PluginCall call) {
        String filename = call.getString("filename");
        String mime = call.getString("mime", "application/octet-stream");
        String data = call.getString("data");
        if (filename == null || filename.isEmpty() || data == null) {
            call.reject("filename and data are required");
            return;
        }

        String safeName = sanitize(filename);
        File dir = new File(getContext().getCacheDir(), EXPORT_DIR);
        if (!dir.exists() && !dir.mkdirs()) {
            call.reject("could not create export directory");
            return;
        }
        File file = new File(dir, safeName);
        byte[] bytes;
        try {
            bytes = Base64.decode(data, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            call.reject("invalid data encoding", e);
            return;
        }
        try (FileOutputStream out = new FileOutputStream(file)) {
            out.write(bytes);
        } catch (IOException e) {
            call.reject("could not write export", e);
            return;
        }

        call.getData().put("cachePath", file.getAbsolutePath());

        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType(mime);
        intent.putExtra(Intent.EXTRA_TITLE, safeName);
        startActivityForResult(call, intent, "saveResult");
    }

    @ActivityCallback
    private void saveResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        String cachePath = call.getString("cachePath");
        if (result.getResultCode() != Activity.RESULT_OK) {
            cleanup(cachePath);
            JSObject ret = new JSObject();
            ret.put("saved", false);
            ret.put("canceled", true);
            call.resolve(ret);
            return;
        }
        Intent data = result.getData();
        Uri uri = data == null ? null : data.getData();
        if (uri == null || cachePath == null) {
            cleanup(cachePath);
            call.reject("no destination returned");
            return;
        }
        try {
            copy(new File(cachePath), uri);
        } catch (IOException e) {
            cleanup(cachePath);
            call.reject("could not write file", e);
            return;
        }
        cleanup(cachePath);
        JSObject ret = new JSObject();
        ret.put("saved", true);
        call.resolve(ret);
    }

    private void copy(File source, Uri destination) throws IOException {
        ContentResolver resolver = getContext().getContentResolver();
        try (
            OutputStream out = resolver.openOutputStream(destination);
            java.io.FileInputStream in = new java.io.FileInputStream(source)
        ) {
            if (out == null) throw new IOException("could not open destination");
            byte[] buffer = new byte[8192];
            int read;
            while ((read = in.read(buffer)) != -1) {
                out.write(buffer, 0, read);
            }
            out.flush();
        }
    }

    private void cleanup(String cachePath) {
        if (cachePath == null) return;
        File file = new File(cachePath);
        if (file.exists()) file.delete();
    }

    /** Strips path separators and traversal so the export cannot escape the cache dir. */
    private static String sanitize(String name) {
        String cleaned = name.replace('\\', '_').replace('/', '_');
        while (cleaned.contains("..")) {
            cleaned = cleaned.replace("..", "_");
        }
        if (cleaned.isEmpty()) cleaned = "export.txt";
        return cleaned;
    }
}
