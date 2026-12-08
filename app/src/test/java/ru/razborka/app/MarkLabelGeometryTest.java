package ru.razborka.app;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class MarkLabelGeometryTest {
    private static final float EPSILON = 0.001f;

    @Test
    public void movesIndependentlyAndStaysInsideImage() {
        MarkLabelGeometry label = new MarkLabelGeometry(20, 30, 1);
        label.move(50, 40, 80, 20, 200, 100);
        assertEquals(70, label.x, EPSILON);
        assertEquals(70, label.y, EPSILON);
        label.move(500, 500, 80, 20, 200, 100);
        assertEquals(120, label.x, EPSILON);
        assertEquals(80, label.y, EPSILON);
        label.move(-500, -500, 80, 20, 200, 100);
        assertEquals(0, label.x, EPSILON);
        assertEquals(0, label.y, EPSILON);
    }

    @Test
    public void resizingBottomRightKeepsTopLeftAndRespectsBounds() {
        MarkLabelGeometry label = new MarkLabelGeometry(20, 10, 1);
        label.resize(80, 0, false, false, 80, 20, .5f, 200, 100);
        assertEquals(2, label.size, EPSILON);
        assertEquals(20, label.x, EPSILON);
        assertEquals(10, label.y, EPSILON);
        label.resize(500, 500, false, false, 80, 20, .5f, 200, 100);
        assertEquals(2.25f, label.size, EPSILON);
    }

    @Test
    public void resizingTopLeftKeepsOppositeCornerAndMinimumSize() {
        MarkLabelGeometry label = new MarkLabelGeometry(50, 40, 1);
        label.resize(-40, -10, true, true, 80, 20, .5f, 200, 100);
        assertEquals(1.5f, label.size, EPSILON);
        assertEquals(10, label.x, EPSILON);
        assertEquals(30, label.y, EPSILON);
        label.resize(500, 500, true, true, 80, 20, .5f, 200, 100);
        assertEquals(.5f, label.size, EPSILON);
        assertEquals(90, label.x, EPSILON);
        assertEquals(50, label.y, EPSILON);
    }
}
