package ru.razborka.app;

import android.content.ContentResolver;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.media.ExifInterface;
import android.net.Uri;
import android.os.Build;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

final class DraftSender {
    private static HttpURLConnection connection(String base, String path) throws IOException {
        URL url = new URL(base + path);
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(15000);
        connection.setReadTimeout(60000);
        connection.setRequestMethod("POST");
        connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        connection.setRequestProperty("X-Requested-With", "XMLHttpRequest");
        connection.setDoOutput(true);
        return connection;
    }

    private static void write(HttpURLConnection connection, JSONObject object) throws IOException {
        byte[] bytes = object.toString().getBytes(StandardCharsets.UTF_8);
        connection.setFixedLengthStreamingMode(bytes.length);
        try (OutputStream output = connection.getOutputStream()) {
            output.write(bytes);
        }
    }

    static void send(ContentResolver resolver, String base, String username, String password,
                     String submissionId, String title, String car, String price, String description,
                     Uri[] photos, Uri[] markedPhotos) throws Exception {
        URL server = new URL(base);
        boolean secure = "https".equalsIgnoreCase(server.getProtocol());
        String host = server.getHost();
        boolean local = "http".equalsIgnoreCase(server.getProtocol())
                && (host.matches("10\\.(?:\\d{1,3}\\.){2}\\d{1,3}")
                || host.matches("192\\.168\\.\\d{1,3}\\.\\d{1,3}")
                || host.matches("172\\.(?:1[6-9]|2\\d|3[01])\\.\\d{1,3}\\.\\d{1,3}")
                || host.matches("127\\.(?:\\d{1,3}\\.){2}\\d{1,3}"));
        if ((!secure && !local) || host.isEmpty() || server.getUserInfo() != null
                || server.getQuery() != null || server.getRef() != null
                || (!server.getPath().isEmpty() && !"/".equals(server.getPath()))) {
            throw new IOException("Укажите HTTPS-адрес сервера или HTTP-адрес в локальной сети, без пути");
        }
        base = base.replaceAll("/+$", "");
        JSONObject draft = new JSONObject();
        draft.put("submission_id", submissionId);
        draft.put("title", title);
        draft.put("car", car);
        draft.put("price", price);
        draft.put("description", description);
        JSONArray images = new JSONArray();
        for (int i = 0; i < photos.length; i++) {
            if (photos[i] != null) {
                JSONObject photo = new JSONObject();
                photo.put("slot", i);
                try {
                    photo.put("data", Base64.encodeToString(jpeg(resolver, photos[i]), Base64.NO_WRAP));
                    if (markedPhotos[i] != null) {
                        photo.put("marked_data", Base64.encodeToString(jpeg(resolver, markedPhotos[i]), Base64.NO_WRAP));
                    }
                } catch (IOException | SecurityException e) {
                    throw new IOException("Не удалось обработать фото № " + (i + 1) + ". Выберите его заново.", e);
                }
                images.put(photo);
            }
        }
        draft.put("photos", images);
        HttpURLConnection login = connection(base, "/api/auth/login");
        String cookie;
        try {
            JSONObject credentials = new JSONObject();
            credentials.put("username", username);
            credentials.put("password", password);
            write(login, credentials);
            int status = login.getResponseCode();
            if (status == 401 || status == 403) throw new IOException("Не удалось войти: проверьте логин и пароль");
            if (status != 200) throw new IOException("Сервер не выполнил вход (код " + status + ")");
            String setCookie = login.getHeaderField("Set-Cookie");
            if (setCookie == null || !setCookie.startsWith("session=")) throw new IOException("Сервер не создал сессию");
            cookie = setCookie.split(";", 2)[0];
        } finally {
            login.disconnect();
        }
        HttpURLConnection upload = connection(base, "/api/admin/drafts");
        try {
            upload.setRequestProperty("Cookie", cookie);
            write(upload, draft);
            int code = upload.getResponseCode();
            if (code != 201) throw new IOException("Сервер не сохранил черновик (код " + code + ")");
        } finally {
            upload.disconnect();
        }
    }

    private static InputStream open(ContentResolver resolver, Uri uri) throws IOException {
        InputStream stream = resolver.openInputStream(uri);
        if (stream == null) throw new IOException("Не удалось прочитать фото");
        return stream;
    }

    static byte[] jpeg(ContentResolver resolver, Uri uri) throws IOException {
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        try (InputStream stream = open(resolver, uri)) { BitmapFactory.decodeStream(stream, null, bounds); }
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) throw new IOException("Не удалось прочитать фото");
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inSampleSize = PhotoSampling.sampleSize(bounds.outWidth, bounds.outHeight);
        Bitmap bitmap;
        try (InputStream stream = open(resolver, uri)) { bitmap = BitmapFactory.decodeStream(stream, null, options); }
        if (bitmap == null) throw new IOException("Не удалось прочитать фото");
        try {
            if (Build.VERSION.SDK_INT >= 24) {
                int orientation;
                try (InputStream stream = open(resolver, uri)) {
                    orientation = new ExifInterface(stream).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL);
                }
                Matrix matrix = new Matrix();
                switch (orientation) {
                    case ExifInterface.ORIENTATION_FLIP_HORIZONTAL: matrix.setScale(-1, 1); break;
                    case ExifInterface.ORIENTATION_ROTATE_180: matrix.setRotate(180); break;
                    case ExifInterface.ORIENTATION_FLIP_VERTICAL: matrix.setScale(1, -1); break;
                    case ExifInterface.ORIENTATION_TRANSPOSE: matrix.setRotate(90); matrix.postScale(-1, 1); break;
                    case ExifInterface.ORIENTATION_ROTATE_90: matrix.setRotate(90); break;
                    case ExifInterface.ORIENTATION_TRANSVERSE: matrix.setRotate(-90); matrix.postScale(-1, 1); break;
                    case ExifInterface.ORIENTATION_ROTATE_270: matrix.setRotate(-90); break;
                    default: break;
                }
                if (!matrix.isIdentity()) {
                    Bitmap rotated = Bitmap.createBitmap(bitmap, 0, 0, bitmap.getWidth(), bitmap.getHeight(), matrix, true);
                    if (rotated != bitmap) { bitmap.recycle(); bitmap = rotated; }
                }
            }
            for (int quality = 85; quality >= 25; quality -= 10) {
                ByteArrayOutputStream output = new ByteArrayOutputStream();
                if (!bitmap.compress(Bitmap.CompressFormat.JPEG, quality, output)) throw new IOException("Не удалось обработать фото");
                if (output.size() <= 1024 * 1024) return output.toByteArray();
            }
            throw new IOException("Не удалось уменьшить фото для отправки");
        } finally {
            bitmap.recycle();
        }
    }
}
