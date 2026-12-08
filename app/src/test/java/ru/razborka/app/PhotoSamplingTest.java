package ru.razborka.app;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class PhotoSamplingTest {
    @Test
    public void smallPhotosUseSampleOne() {
        assertEquals(1, PhotoSampling.sampleSize(1200, 1600));
    }

    @Test
    public void largePhotosUsePowerOfTwoSample() {
        assertEquals(4, PhotoSampling.sampleSize(4032, 3024));
        assertEquals(8, PhotoSampling.sampleSize(5000, 9000));
    }
}
