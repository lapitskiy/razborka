package ru.razborka.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.ImageFormat;
import android.graphics.Matrix;
import android.graphics.RectF;
import android.graphics.SurfaceTexture;
import android.hardware.camera2.CameraAccessException;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CaptureRequest;
import android.media.Image;
import android.media.ImageReader;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.util.Size;
import android.view.Gravity;
import android.view.Surface;
import android.view.TextureView;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.Arrays;

public class PhotoActivity extends Activity {
    private static final int CAMERA_PERMISSION = 1;
    private static final int GALLERY_REQUEST = 2;
    private TextureView preview;
    private FrameLayout previewContainer;
    private TextView shutter;
    private final Handler cameraHandler = new Handler(android.os.Looper.getMainLooper());
    private boolean active;
    private boolean opening;
    private int cameraGeneration;
    private CameraDevice camera;
    private CameraCaptureSession session;
    private ImageReader imageReader;
    private Size previewSize;
    private int sensorOrientation;
    private boolean capturing;

    private final TextureView.SurfaceTextureListener surfaceListener = new TextureView.SurfaceTextureListener() {
        @Override
        public void onSurfaceTextureAvailable(SurfaceTexture surface, int width, int height) {
            openCamera();
        }

        @Override
        public void onSurfaceTextureSizeChanged(SurfaceTexture surface, int width, int height) {
            transformPreview(width, height);
        }

        @Override
        public boolean onSurfaceTextureDestroyed(SurfaceTexture surface) {
            return true;
        }

        @Override
        public void onSurfaceTextureUpdated(SurfaceTexture surface) { }
    };

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setBackgroundColor(Color.BLACK);
        setContentView(layout);

        TextView title = label(getIntent().getStringExtra("title"), 18);
        title.setPadding(dp(16), dp(14), dp(16), dp(14));
        layout.addView(title);

        previewContainer = new FrameLayout(this);
        preview = new TextureView(this);
        preview.setSurfaceTextureListener(surfaceListener);
        previewContainer.addView(preview, new FrameLayout.LayoutParams(-1, -1, Gravity.CENTER));
        previewContainer.addOnLayoutChangeListener((v, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom) -> updatePreviewSize());
        layout.addView(previewContainer, new LinearLayout.LayoutParams(-1, 0, 1));

        LinearLayout controls = new LinearLayout(this);
        controls.setGravity(Gravity.CENTER);
        controls.setPadding(dp(8), dp(16), dp(8), dp(20));
        TextView cancel = label("Отмена", 15);
        cancel.setOnClickListener(v -> finish());
        controls.addView(cancel, new LinearLayout.LayoutParams(0, dp(60), 1));
        shutter = label("●", 48);
        shutter.setContentDescription("Сфотографировать");
        shutter.setOnClickListener(v -> takePhoto());
        controls.addView(shutter, new LinearLayout.LayoutParams(0, dp(60), 1));
        TextView gallery = label("Галерея", 15);
        gallery.setOnClickListener(v -> openGallery());
        controls.addView(gallery, new LinearLayout.LayoutParams(0, dp(60), 1));
        layout.addView(controls);

        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.CAMERA}, CAMERA_PERMISSION);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        active = true;
        if (preview.isAvailable()) openCamera();
    }

    @Override
    protected void onPause() {
        active = false;
        capturing = false;
        shutter.setEnabled(true);
        cameraGeneration++;
        opening = false;
        closeCamera();
        super.onPause();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == CAMERA_PERMISSION) {
            if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                if (preview.isAvailable()) openCamera();
            } else {
                Toast.makeText(this, "Разрешите доступ к камере в настройках или выберите фото из галереи", Toast.LENGTH_LONG).show();
            }
        }
    }

    @SuppressLint("MissingPermission")
    private void openCamera() {
        if (!active || opening || camera != null || checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) return;
        CameraManager manager = (CameraManager) getSystemService(CAMERA_SERVICE);
        try {
            String cameraId = null;
            CameraCharacteristics characteristics = null;
            for (String id : manager.getCameraIdList()) {
                CameraCharacteristics candidate = manager.getCameraCharacteristics(id);
                Integer facing = candidate.get(CameraCharacteristics.LENS_FACING);
                if (facing != null && facing == CameraCharacteristics.LENS_FACING_BACK) {
                    cameraId = id;
                    characteristics = candidate;
                    break;
                }
            }
            if (cameraId == null) {
                Toast.makeText(this, "Камера недоступна. Выберите фото из галереи", Toast.LENGTH_LONG).show();
                return;
            }
            android.hardware.camera2.params.StreamConfigurationMap map = characteristics.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
            Integer orientation = characteristics.get(CameraCharacteristics.SENSOR_ORIENTATION);
            if (map == null || orientation == null) return;
            sensorOrientation = orientation;
            Size[] jpegSizes = map.getOutputSizes(ImageFormat.JPEG);
            Size jpegSize = null;
            for (Size size : jpegSizes) {
                if (size.getWidth() <= 1920 && size.getHeight() <= 1920
                        && (jpegSize == null || (long) size.getWidth() * size.getHeight() > (long) jpegSize.getWidth() * jpegSize.getHeight())) {
                    jpegSize = size;
                }
            }
            if (jpegSize == null) jpegSize = jpegSizes[jpegSizes.length - 1];
            previewSize = map.getOutputSizes(SurfaceTexture.class)[0];
            for (Size size : map.getOutputSizes(SurfaceTexture.class)) {
                if (size.getWidth() <= 1920 && size.getHeight() <= 1920
                        && Math.abs((float) size.getWidth() / size.getHeight() - (float) jpegSize.getWidth() / jpegSize.getHeight()) < 0.02f) {
                    previewSize = size;
                    break;
                }
            }
            imageReader = ImageReader.newInstance(jpegSize.getWidth(), jpegSize.getHeight(), ImageFormat.JPEG, 2);
            imageReader.setOnImageAvailableListener(reader -> savePhoto(reader), cameraHandler);
            updatePreviewSize();
            opening = true;
            int generation = ++cameraGeneration;
            manager.openCamera(cameraId, new CameraDevice.StateCallback() {
                @Override
                public void onOpened(CameraDevice device) {
                    if (!active || generation != cameraGeneration) {
                        device.close();
                        return;
                    }
                    opening = false;
                    camera = device;
                    startPreview();
                }

                @Override
                public void onDisconnected(CameraDevice device) {
                    device.close();
                    if (generation != cameraGeneration) return;
                    opening = false;
                    camera = null;
                    }

                    @Override
                    public void onError(CameraDevice device, int error) {
                    device.close();
                    if (generation != cameraGeneration) return;
                    opening = false;
                    camera = null;
                    runOnUiThread(() -> Toast.makeText(PhotoActivity.this, "Не удалось открыть камеру", Toast.LENGTH_SHORT).show());
                }
            }, cameraHandler);
        } catch (CameraAccessException | SecurityException e) {
            opening = false;
            closeCamera();
            Toast.makeText(this, "Не удалось открыть камеру", Toast.LENGTH_SHORT).show();
        }
    }

    private void startPreview() {
        try {
            SurfaceTexture texture = preview.getSurfaceTexture();
            if (camera == null || texture == null || imageReader == null) return;
            texture.setDefaultBufferSize(previewSize.getWidth(), previewSize.getHeight());
            Surface surface = new Surface(texture);
            CaptureRequest.Builder request = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
            request.addTarget(surface);
            camera.createCaptureSession(Arrays.asList(surface, imageReader.getSurface()), new CameraCaptureSession.StateCallback() {
                @Override
                public void onConfigured(CameraCaptureSession configured) {
                    if (camera == null) {
                        configured.close();
                        return;
                    }
                    session = configured;
                    try {
                        request.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE);
                        session.setRepeatingRequest(request.build(), null, cameraHandler);
                    } catch (CameraAccessException e) {
                        runOnUiThread(() -> Toast.makeText(PhotoActivity.this, "Не удалось запустить камеру", Toast.LENGTH_SHORT).show());
                    }
                }

                @Override
                public void onConfigureFailed(CameraCaptureSession configured) {
                    runOnUiThread(() -> Toast.makeText(PhotoActivity.this, "Не удалось запустить камеру", Toast.LENGTH_SHORT).show());
                }
            }, cameraHandler);
        } catch (CameraAccessException e) {
            runOnUiThread(() -> Toast.makeText(this, "Не удалось запустить камеру", Toast.LENGTH_SHORT).show());
        }
    }

    private void updatePreviewSize() {
        if (previewSize == null || previewContainer.getWidth() == 0 || previewContainer.getHeight() == 0) return;
        int rotation = getWindowManager().getDefaultDisplay().getRotation();
        int degrees = rotation == Surface.ROTATION_90 ? 90 : rotation == Surface.ROTATION_180 ? 180 : rotation == Surface.ROTATION_270 ? 270 : 0;
        boolean rotated = (sensorOrientation - degrees + 360) % 180 != 0;
        int[] size = PreviewDimensions.fit(previewContainer.getWidth(), previewContainer.getHeight(),
                rotated ? previewSize.getHeight() : previewSize.getWidth(),
                rotated ? previewSize.getWidth() : previewSize.getHeight());
        FrameLayout.LayoutParams params = (FrameLayout.LayoutParams) preview.getLayoutParams();
        if (params.width != size[0] || params.height != size[1]) {
            params.width = size[0];
            params.height = size[1];
            preview.setLayoutParams(params);
        }
        transformPreview(size[0], size[1]);
    }

    private void transformPreview(int width, int height) {
        if (previewSize == null || width == 0 || height == 0) return;
        int rotation = getWindowManager().getDefaultDisplay().getRotation();
        Matrix matrix = new Matrix();
        RectF view = new RectF(0, 0, width, height);
        if (rotation == Surface.ROTATION_90 || rotation == Surface.ROTATION_270) {
            RectF buffer = new RectF(0, 0, previewSize.getHeight(), previewSize.getWidth());
            buffer.offset(view.centerX() - buffer.centerX(), view.centerY() - buffer.centerY());
            matrix.setRectToRect(view, buffer, Matrix.ScaleToFit.FILL);
            float scale = Math.max((float) height / previewSize.getHeight(), (float) width / previewSize.getWidth());
            matrix.postScale(scale, scale, view.centerX(), view.centerY());
            matrix.postRotate(90 * (rotation - 2), view.centerX(), view.centerY());
        } else if (rotation == Surface.ROTATION_180) {
            matrix.postRotate(180, view.centerX(), view.centerY());
        }
        preview.setTransform(matrix);
    }

    private void takePhoto() {
        if (capturing || camera == null || session == null || imageReader == null) {
            Toast.makeText(this, "Камера пока недоступна", Toast.LENGTH_SHORT).show();
            return;
        }
        capturing = true;
        shutter.setEnabled(false);
        try {
            CaptureRequest.Builder request = camera.createCaptureRequest(CameraDevice.TEMPLATE_STILL_CAPTURE);
            request.addTarget(imageReader.getSurface());
            request.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE);
            int rotation = getWindowManager().getDefaultDisplay().getRotation();
            int degrees = rotation == Surface.ROTATION_90 ? 90 : rotation == Surface.ROTATION_180 ? 180 : rotation == Surface.ROTATION_270 ? 270 : 0;
            request.set(CaptureRequest.JPEG_ORIENTATION, (sensorOrientation - degrees + 360) % 360);
            session.capture(request.build(), new CameraCaptureSession.CaptureCallback() {
                @Override
                public void onCaptureFailed(CameraCaptureSession session, CaptureRequest request, android.hardware.camera2.CaptureFailure failure) {
                    runOnUiThread(() -> photoFailed());
                }
            }, cameraHandler);
        } catch (CameraAccessException | IllegalStateException e) {
            photoFailed();
        }
    }

    private void savePhoto(ImageReader reader) {
        File file = null;
        try (Image image = reader.acquireNextImage()) {
            if (image == null) throw new IOException();
            File directory = new File(getFilesDir(), "photos");
            if (!directory.exists() && !directory.mkdirs()) throw new IOException();
            file = File.createTempFile("photo_", ".jpg", directory);
            ByteBuffer buffer = image.getPlanes()[0].getBuffer();
            byte[] bytes = new byte[buffer.remaining()];
            buffer.get(bytes);
            try (FileOutputStream output = new FileOutputStream(file)) {
                output.write(bytes);
            }
            String path = file.getAbsolutePath();
            runOnUiThread(() -> {
                Intent result = new Intent();
                result.putExtra("photo_path", path);
                setResult(RESULT_OK, result);
                finish();
            });
        } catch (IOException | IllegalStateException e) {
            if (file != null) file.delete();
            runOnUiThread(() -> photoFailed());
        }
    }

    private void photoFailed() {
        capturing = false;
        shutter.setEnabled(true);
        Toast.makeText(this, "Не удалось сохранить фотографию", Toast.LENGTH_SHORT).show();
    }

    private void openGallery() {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("image/*");
        startActivityForResult(intent, GALLERY_REQUEST);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != GALLERY_REQUEST || resultCode != RESULT_OK || data == null || data.getData() == null) return;
        Uri uri = data.getData();
        try {
            getContentResolver().takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent result = new Intent();
            result.setData(uri);
            result.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            setResult(RESULT_OK, result);
            finish();
        } catch (SecurityException e) {
            Toast.makeText(this, "Не удалось получить доступ к фото", Toast.LENGTH_SHORT).show();
        }
    }

    private void closeCamera() {
        if (session != null) {
            session.close();
            session = null;
        }
        if (camera != null) {
            camera.close();
            camera = null;
        }
        if (imageReader != null) {
            imageReader.close();
            imageReader = null;
        }
    }

    private TextView label(String text, int size) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(size);
        view.setTextColor(Color.WHITE);
        view.setGravity(Gravity.CENTER);
        return view;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
