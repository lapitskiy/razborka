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

    private static String validateBase(String base) throws IOException {
        URL server = new URL(base);
        boolean secure = "https".equalsIgnoreCase(server.getProtocol());
        String host = server.getHost();
        if (!secure || host.isEmpty() || server.getUserInfo() != null
                || server.getQuery() != null || server.getRef() != null
                || (!server.getPath().isEmpty() && !"/".equals(server.getPath()))) {
            throw new IOException("Укажите HTTPS-адрес сервера без пути");
            }
            return base.replaceAll("/+$", "");
            }

            static String register(String base, String username, String password) throws Exception {
            HttpURLConnection login = connection(validateBase(base), "/api/auth/device");
            try {
            JSONObject credentials = new JSONObject();
            credentials.put("username", username);
            credentials.put("password", password);
            write(login, credentials);
            int status = login.getResponseCode();
            if (status == 401 || status == 403) throw new IOException("Не удалось войти: проверьте логин и пароль");
            if (status != 200) throw new IOException("Сервер не выполнил вход (код " + status + ")");
            try (InputStream input = login.getInputStream(); ByteArrayOutputStream body = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[1024];
                int count;
                while ((count = input.read(buffer)) != -1) {
                    body.write(buffer, 0, count);
                    if (body.size() > 4096) throw new IOException("Сервер вернул неверный ответ");
                }
                String token = new JSONObject(body.toString("UTF-8")).optString("token", "");
                if (!token.matches("[A-Za-z0-9_-]{40,100}")) throw new IOException("Сервер вернул неверный ответ");
                return token;
            }
            } finally {
            login.disconnect();
            }
            }

            static void revoke(String base, String token) throws Exception {
            HttpURLConnection connection = connection(validateBase(base), "/api/auth/device/revoke");
            try {
            connection.setRequestProperty("Authorization", "Bearer " + token);
            write(connection, new JSONObject());
            int status = connection.getResponseCode();
            if (status != 200 && status != 401) throw new IOException("Не удалось выйти (код " + status + ")");
            } finally {
            connection.disconnect();
            }
            }

            static void send(ContentResolver resolver, String base, String token,
                     String submissionId, String title, String car, String price, String description,
                     Uri[] photos, Uri[] markedPhotos) throws Exception {
            base = validateBase(base);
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
        boolean hasMarkedPhotos = false;
        for (Uri markedPhoto : markedPhotos) {
            if (markedPhoto != null) { hasMarkedPhotos = true; break; }
        }
        if (hasMarkedPhotos) {
            HttpURLConnection check = (HttpURLConnection) new URL(base + "/api/admin/drafts/marked-support").openConnection();
            try {
                check.setInstanceFollowRedirects(false);
                check.setConnectTimeout(15000);
                check.setReadTimeout(15000);
                check.setRequestProperty("Authorization", "Bearer " + token);
                if (check.getResponseCode() != 200) {
                    throw new IOException("Сервер не поддерживает фото с отметками. Обновите сервер и повторите отправку.");
                }
                try (InputStream input = check.getInputStream(); ByteArrayOutputStream body = new ByteArrayOutputStream()) {
                    byte[] buffer = new byte[1024];
                    int count;
                    while ((count = input.read(buffer)) != -1) {
                        body.write(buffer, 0, count);
                        if (body.size() > 4096) throw new IOException("Сервер вернул неверный ответ.");
                    }
                    if (!new JSONObject(body.toString("UTF-8")).optBoolean("marked_photos", false)) {
                        throw new IOException("Сервер не поддерживает фото с отметками. Обновите сервер и повторите отправку.");
                    }
                }
            } finally {
                check.disconnect();
            }
        }
        HttpURLConnection upload = connection(base, "/api/admin/drafts");
        try {
            upload.setRequestProperty("Authorization", "Bearer " + token);
            write(upload, draft);
            int code = upload.getResponseCode();
            if (code == 401) throw new IOException("Доступ устройства отозван. Выйдите и войдите снова.");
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
