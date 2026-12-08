package ru.razborka.app;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.RectF;
import android.net.Uri;
import android.os.Bundle;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.ScaleGestureDetector;
import android.view.View;
import android.view.WindowManager;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.util.ArrayList;
import java.util.UUID;

public class MarkPhotoActivity extends Activity {
    private Editor editor;
    private String kind = "Царапина";
    private TextView scratch;
    private TextView dent;

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN, WindowManager.LayoutParams.FLAG_FULLSCREEN);
        try {
            byte[] bytes = DraftSender.jpeg(getContentResolver(), Uri.parse(getIntent().getStringExtra("photo")));
            Bitmap bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
            if (bitmap == null) throw new IllegalArgumentException();
            editor = new Editor(bitmap, state == null ? getIntent().getStringExtra("marks") : state.getString("marks"));
        } catch (Exception e) {
            Toast.makeText(this, "Не удалось открыть фото", Toast.LENGTH_LONG).show();
            finish();
            return;
        }
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.BLACK);
        TextView hint = label("Выберите дефект и нажмите на фото. Двумя пальцами меняйте масштаб.", 14);
        hint.setPadding(dp(12), dp(8), dp(12), dp(8));
        root.addView(hint);
        LinearLayout types = new LinearLayout(this);
        scratch = button("Царапина");
        dent = button("Вмятина");
        types.addView(scratch, new LinearLayout.LayoutParams(0, dp(48), 1));
        types.addView(dent, new LinearLayout.LayoutParams(0, dp(48), 1));
        scratch.setOnClickListener(v -> selectKind("Царапина"));
        dent.setOnClickListener(v -> selectKind("Вмятина"));
        root.addView(types);
        root.addView(editor, new LinearLayout.LayoutParams(-1, 0, 1));
        TextView instructions = label("Значок — переместить отметку, надпись и её уголки — переместить или изменить размер.", 13);
        instructions.setPadding(dp(8), dp(4), dp(8), dp(4));
        root.addView(instructions);
        LinearLayout actions = new LinearLayout(this);
        TextView cancel = button("Отмена");
        TextView delete = button("Удалить");
        TextView save = button("Сохранить");
        actions.addView(cancel, new LinearLayout.LayoutParams(0, dp(52), 1));
        actions.addView(delete, new LinearLayout.LayoutParams(0, dp(52), 1));
        actions.addView(save, new LinearLayout.LayoutParams(0, dp(52), 1));
        cancel.setOnClickListener(v -> finish());
        delete.setOnClickListener(v -> editor.deleteSelected());
        save.setOnClickListener(v -> save());
        root.addView(actions);
        setContentView(root);
        selectKind("Царапина");
    }

    @Override
    protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        if (editor != null) state.putString("marks", editor.json());
    }

    private void selectKind(String value) {
        kind = value;
        scratch.setBackgroundColor(value.equals("Царапина") ? 0xffc64f2b : 0xff333333);
        dent.setBackgroundColor(value.equals("Вмятина") ? 0xffc64f2b : 0xff333333);
    }

    private TextView label(String text, int size) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(size);
        view.setTextColor(Color.WHITE);
        view.setGravity(Gravity.CENTER);
        return view;
    }

    private TextView button(String text) {
        TextView view = label(text, 15);
        view.setBackgroundColor(0xff333333);
        return view;
    }

    private int dp(float value) { return Math.round(value * getResources().getDisplayMetrics().density); }

    private void save() {
        Intent result = new Intent();
        result.putExtra("marks", editor.json());
        if (!editor.marks.isEmpty()) {
            File file = new File(getFilesDir(), "marked_" + UUID.randomUUID() + ".jpg");
            try {
                Bitmap output = editor.bitmap.copy(Bitmap.Config.ARGB_8888, true);
                if (output == null) throw new IllegalStateException();
                editor.drawMarks(new Canvas(output), false);
                try (FileOutputStream stream = new FileOutputStream(file)) {
                    if (!output.compress(Bitmap.CompressFormat.JPEG, 90, stream)) throw new IllegalStateException();
                } finally { output.recycle(); }
                result.putExtra("marked_path", file.getAbsolutePath());
            } catch (Exception e) {
                file.delete();
                Toast.makeText(this, "Не удалось сохранить разметку", Toast.LENGTH_LONG).show();
                return;
            }
        }
        setResult(RESULT_OK, result);
        finish();
    }

    private static class Mark {
        RectF rect;
        String kind;
        MarkLabelGeometry label;
        Mark(RectF rect, String kind) { this.rect = rect; this.kind = kind; }
    }

    private class Editor extends View {
        final Bitmap bitmap;
        final ArrayList<Mark> marks = new ArrayList<>();
        final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
        final ScaleGestureDetector scaleDetector;
        float scale = 1, offsetX, offsetY, lastX, lastY, downX, downY;
        boolean initialized, moved, multi;
        int selected = -1, mode;

        Editor(Bitmap bitmap, String saved) throws JSONException {
            super(MarkPhotoActivity.this);
            this.bitmap = bitmap;
            if (saved != null) {
                JSONArray array = new JSONArray(saved);
                for (int i = 0; i < array.length(); i++) {
                    JSONObject item = array.getJSONObject(i);
                    Mark mark = new Mark(new RectF((float)item.getDouble("l"), (float)item.getDouble("t"),
                            (float)item.getDouble("r"), (float)item.getDouble("b")), item.getString("kind"));
                    initLabel(mark);
                    if (item.has("labelX") && item.has("labelY") && item.has("labelSize")) {
                        mark.label = new MarkLabelGeometry((float)item.getDouble("labelX"),
                                (float)item.getDouble("labelY"), (float)item.getDouble("labelSize"));
                    }
                    marks.add(mark);
                }
            }
            scaleDetector = new ScaleGestureDetector(MarkPhotoActivity.this, new ScaleGestureDetector.SimpleOnScaleGestureListener() {
                @Override public boolean onScale(ScaleGestureDetector detector) {
                    float old = scale;
                    float fit = Math.min((float)getWidth() / bitmap.getWidth(), (float)getHeight() / bitmap.getHeight());
                    scale = Math.max(fit, Math.min(fit * 6, scale * detector.getScaleFactor()));
                    offsetX = detector.getFocusX() - (detector.getFocusX() - offsetX) * scale / old;
                    offsetY = detector.getFocusY() - (detector.getFocusY() - offsetY) * scale / old;
                    invalidate();
                    return true;
                }
            });
        }

        String json() {
            JSONArray array = new JSONArray();
            try {
                for (Mark mark : marks) {
                    JSONObject object = new JSONObject();
                    object.put("l", mark.rect.left); object.put("t", mark.rect.top);
                    object.put("r", mark.rect.right); object.put("b", mark.rect.bottom);
                    object.put("kind", mark.kind);
                    object.put("labelX", mark.label.x); object.put("labelY", mark.label.y);
                    object.put("labelSize", mark.label.size); array.put(object);
                }
            } catch (JSONException e) { throw new IllegalStateException(e); }
            return array.toString();
        }

        float unit() {
            return Math.max(bitmap.getWidth(), bitmap.getHeight()) / 500f;
        }

        float labelWidthFactor(Mark mark) {
            paint.setTextSize(15); paint.setFakeBoldText(true);
            float width = paint.measureText(mark.kind) + 8;
            paint.setFakeBoldText(false);
            return width;
        }

        void initLabel(Mark mark) {
            float size = Math.min(unit(), Math.min(bitmap.getWidth() / labelWidthFactor(mark), bitmap.getHeight() / 20f));
            float y = mark.rect.top >= 24 * size ? mark.rect.top - 24 * size : mark.rect.bottom + 4 * size;
            mark.label = new MarkLabelGeometry(mark.rect.left, y, size);
            mark.label.move(0, 0, labelWidthFactor(mark), 20, bitmap.getWidth(), bitmap.getHeight());
        }

        RectF labelRect(Mark mark) {
            return new RectF(mark.label.x, mark.label.y, mark.label.x + labelWidthFactor(mark) * mark.label.size,
                    mark.label.y + 20 * mark.label.size);
        }

        float iconX(RectF rect) {
            float radius = 10 * unit();
            return rect.right + 2 * radius <= bitmap.getWidth() ? rect.right + radius : Math.max(radius, rect.left - radius);
        }

        float iconY(RectF rect) {
            return Math.max(10 * unit(), Math.min(bitmap.getHeight() - 10 * unit(), rect.centerY()));
        }

        void deleteSelected() {
            if (selected >= 0) { marks.remove(selected); selected = -1; invalidate(); }
        }

        @Override protected void onDraw(Canvas canvas) {
            super.onDraw(canvas);
            if (!initialized && getWidth() > 0 && getHeight() > 0) {
                scale = Math.min((float)getWidth() / bitmap.getWidth(), (float)getHeight() / bitmap.getHeight());
                offsetX = (getWidth() - bitmap.getWidth() * scale) / 2;
                offsetY = (getHeight() - bitmap.getHeight() * scale) / 2;
                initialized = true;
            }
            canvas.save();
            canvas.translate(offsetX, offsetY);
            canvas.scale(scale, scale);
            paint.setStyle(Paint.Style.FILL); paint.setColor(Color.WHITE);
            canvas.drawBitmap(bitmap, 0, 0, paint);
            drawMarks(canvas, true);
            canvas.restore();
        }

        void drawMarks(Canvas canvas, boolean handles) {
            float unit = unit();
            for (int i = 0; i < marks.size(); i++) {
                Mark mark = marks.get(i);
                RectF label = labelRect(mark);
                paint.setColor(mark.kind.equals("Вмятина") ? 0xffffcc00 : 0xffff4433);
                paint.setStyle(Paint.Style.STROKE); paint.setStrokeWidth(3 * unit);
                float fromX = Math.max(label.left, Math.min(label.right, mark.rect.centerX()));
                float fromY = Math.max(label.top, Math.min(label.bottom, mark.rect.centerY()));
                float toX = Math.max(mark.rect.left, Math.min(mark.rect.right, label.centerX()));
                float toY = Math.max(mark.rect.top, Math.min(mark.rect.bottom, label.centerY()));
                canvas.drawLine(fromX, fromY, toX, toY, paint);
                canvas.drawRect(mark.rect, paint);
                paint.setStyle(Paint.Style.FILL);
                canvas.drawRect(label, paint);
                paint.setColor(Color.BLACK); paint.setTextSize(15 * mark.label.size); paint.setFakeBoldText(true);
                canvas.drawText(mark.kind, label.left + 4 * mark.label.size, label.top + 15 * mark.label.size, paint);
                paint.setFakeBoldText(false);
                if (handles) {
                    float ix = iconX(mark.rect), iy = iconY(mark.rect);
                    paint.setColor(0xff333333);
                    canvas.drawCircle(ix, iy, 10 * unit, paint);
                    paint.setColor(Color.WHITE); paint.setStyle(Paint.Style.STROKE); paint.setStrokeWidth(2 * unit);
                    canvas.drawLine(ix - 6 * unit, iy, ix + 6 * unit, iy, paint);
                    canvas.drawLine(ix, iy - 6 * unit, ix, iy + 6 * unit, paint);
                    canvas.drawLine(ix - 6 * unit, iy, ix - 3 * unit, iy - 3 * unit, paint);
                    canvas.drawLine(ix - 6 * unit, iy, ix - 3 * unit, iy + 3 * unit, paint);
                    canvas.drawLine(ix + 6 * unit, iy, ix + 3 * unit, iy - 3 * unit, paint);
                    canvas.drawLine(ix + 6 * unit, iy, ix + 3 * unit, iy + 3 * unit, paint);
                    canvas.drawLine(ix, iy - 6 * unit, ix - 3 * unit, iy - 3 * unit, paint);
                    canvas.drawLine(ix, iy - 6 * unit, ix + 3 * unit, iy - 3 * unit, paint);
                    canvas.drawLine(ix, iy + 6 * unit, ix - 3 * unit, iy + 3 * unit, paint);
                    canvas.drawLine(ix, iy + 6 * unit, ix + 3 * unit, iy + 3 * unit, paint);
                    paint.setStyle(Paint.Style.FILL);
                    if (i == selected) {
                        canvas.drawCircle(mark.rect.left, mark.rect.top, 5 * unit, paint);
                        canvas.drawCircle(mark.rect.right, mark.rect.bottom, 5 * unit, paint);
                        canvas.drawCircle(label.left, label.top, 4 * unit, paint);
                        canvas.drawCircle(label.right, label.top, 4 * unit, paint);
                        canvas.drawCircle(label.left, label.bottom, 4 * unit, paint);
                        canvas.drawCircle(label.right, label.bottom, 4 * unit, paint);
                    }
                }
            }
        }

        @Override public boolean onTouchEvent(MotionEvent event) {
            scaleDetector.onTouchEvent(event);
            if (event.getPointerCount() > 1) { multi = true; return true; }
            float x = event.getX(), y = event.getY();
            if (event.getActionMasked() == MotionEvent.ACTION_DOWN) {
                multi = false; moved = false; downX = lastX = x; downY = lastY = y; mode = 0;
                float bx = (x - offsetX) / scale, by = (y - offsetY) / scale;
                float tolerance = dp(24) / scale;
                for (int i = marks.size() - 1; i >= 0; i--) {
                    Mark item = marks.get(i);
                    RectF r = item.rect;
                    RectF label = labelRect(item);
                    float handleTolerance = Math.min(tolerance, Math.min(label.width(), label.height()) / 3f);
                    boolean nearLeft = Math.abs(bx - label.left) <= handleTolerance;
                    boolean nearRight = Math.abs(bx - label.right) <= handleTolerance;
                    boolean nearTop = Math.abs(by - label.top) <= handleTolerance;
                    boolean nearBottom = Math.abs(by - label.bottom) <= handleTolerance;
                    boolean labelHandle = i == selected && (nearLeft || nearRight) && (nearTop || nearBottom);
                    boolean onLabel = label.contains(bx, by);
                    boolean onIcon = Math.hypot(bx - iconX(r), by - iconY(r)) <= Math.max(10 * unit(), tolerance);
                    if (labelHandle || onLabel || onIcon || (bx >= r.left - tolerance && bx <= r.right + tolerance && by >= r.top - tolerance && by <= r.bottom + tolerance)) {
                        selected = i;
                        if (labelHandle) mode = 64 | (nearLeft ? 1 : 2) | (nearTop ? 4 : 8);
                        else if (onLabel) mode = 32;
                        else if (onIcon) mode = 16;
                        else {
                            float edgeX = Math.min(tolerance, (r.right - r.left) / 4f);
                            float edgeY = Math.min(tolerance, (r.bottom - r.top) / 4f);
                            if (Math.abs(bx - r.left) < edgeX) mode |= 1;
                            else if (Math.abs(bx - r.right) < edgeX) mode |= 2;
                            if (Math.abs(by - r.top) < edgeY) mode |= 4;
                            else if (Math.abs(by - r.bottom) < edgeY) mode |= 8;
                            if (mode == 0) mode = 16;
                        }
                        invalidate(); break;
                    }
                }
                return true;
            }
            if (event.getActionMasked() == MotionEvent.ACTION_MOVE && !multi) {
                if (Math.hypot(x - downX, y - downY) > dp(5)) moved = true;
                float dx = (x - lastX) / scale, dy = (y - lastY) / scale;
                if (moved && mode != 0 && selected >= 0) {
                    Mark mark = marks.get(selected);
                    RectF r = mark.rect;
                    float min = Math.max(10, Math.min(bitmap.getWidth(), bitmap.getHeight()) / 30f);
                    if (mode == 32) {
                        mark.label.move(dx, dy, labelWidthFactor(mark), 20, bitmap.getWidth(), bitmap.getHeight());
                    } else if ((mode & 64) != 0) {
                        mark.label.resize(dx, dy, (mode & 1) != 0, (mode & 4) != 0,
                                labelWidthFactor(mark), 20, .5f * unit(), bitmap.getWidth(), bitmap.getHeight());
                    } else if (mode == 16) {
                        dx = Math.max(-r.left, Math.min(bitmap.getWidth() - r.right, dx));
                        dy = Math.max(-r.top, Math.min(bitmap.getHeight() - r.bottom, dy));
                        r.offset(dx, dy);
                    } else {
                        if ((mode & 1) != 0) r.left = Math.max(0, Math.min(r.right - min, r.left + dx));
                        if ((mode & 2) != 0) r.right = Math.min(bitmap.getWidth(), Math.max(r.left + min, r.right + dx));
                        if ((mode & 4) != 0) r.top = Math.max(0, Math.min(r.bottom - min, r.top + dy));
                        if ((mode & 8) != 0) r.bottom = Math.min(bitmap.getHeight(), Math.max(r.top + min, r.bottom + dy));
                    }
                } else if (moved && mode == 0) { offsetX += x - lastX; offsetY += y - lastY; }
                lastX = x; lastY = y; invalidate();
            } else if (event.getActionMasked() == MotionEvent.ACTION_UP && !multi && !moved && mode == 0) {
                float bx = (x - offsetX) / scale, by = (y - offsetY) / scale;
                if (bx >= 0 && bx <= bitmap.getWidth() && by >= 0 && by <= bitmap.getHeight()) {
                    float w = bitmap.getWidth() * .2f, h = bitmap.getHeight() * .2f;
                    float left = Math.max(0, Math.min(bitmap.getWidth() - w, bx - w / 2));
                    float top = Math.max(0, Math.min(bitmap.getHeight() - h, by - h / 2));
                    Mark mark = new Mark(new RectF(left, top, left + w, top + h), kind);
                    initLabel(mark);
                    marks.add(mark);
                    selected = marks.size() - 1;
                    invalidate();
                }
            }
            return true;
        }
    }
}
