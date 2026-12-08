package ru.razborka.app;

import static org.junit.Assert.assertArrayEquals;

import org.junit.Test;

public class PreviewDimensionsTest {
    @Test
    public void portraitImageFitsWideContainerWithoutDistortion() {
        assertArrayEquals(new int[]{1080, 1440}, PreviewDimensions.fit(1080, 1800, 3, 4));
    }

    @Test
    public void landscapeImageFitsTallContainerWithoutDistortion() {
        assertArrayEquals(new int[]{1080, 810}, PreviewDimensions.fit(1080, 1800, 4, 3));
    }

    @Test
    public void imageFitsContainerLimitedByHeight() {
        assertArrayEquals(new int[]{600, 800}, PreviewDimensions.fit(1200, 800, 3, 4));
    }
}
