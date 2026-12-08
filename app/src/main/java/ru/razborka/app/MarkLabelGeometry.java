package ru.razborka.app;

final class MarkLabelGeometry {
    float x, y, size;

    MarkLabelGeometry(float x, float y, float size) {
        this.x = x;
        this.y = y;
        this.size = size;
    }

    void move(float dx, float dy, float widthFactor, float heightFactor, float imageWidth, float imageHeight) {
        x = clamp(x + dx, 0, Math.max(0, imageWidth - size * widthFactor));
        y = clamp(y + dy, 0, Math.max(0, imageHeight - size * heightFactor));
    }

    void resize(float dx, float dy, boolean left, boolean top, float widthFactor, float heightFactor,
                float minSize, float imageWidth, float imageHeight) {
        float right = x + size * widthFactor;
        float bottom = y + size * heightFactor;
        float anchorX = left ? right : x;
        float anchorY = top ? bottom : y;
        float deltaX = (left ? -dx : dx) / widthFactor;
        float deltaY = (top ? -dy : dy) / heightFactor;
        float delta = Math.abs(deltaX) > Math.abs(deltaY) ? deltaX : deltaY;
        float maxWidth = left ? anchorX : imageWidth - anchorX;
        float maxHeight = top ? anchorY : imageHeight - anchorY;
        float maxSize = Math.min(maxWidth / widthFactor, maxHeight / heightFactor);
        size = clamp(size + delta, Math.min(minSize, maxSize), maxSize);
        x = left ? anchorX - size * widthFactor : anchorX;
        y = top ? anchorY - size * heightFactor : anchorY;
    }

    private static float clamp(float value, float min, float max) {
        return Math.max(min, Math.min(max, value));
    }
}
