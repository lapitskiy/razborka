package ru.razborka.app;

final class PhotoSampling {
    private PhotoSampling() {}

    static int sampleSize(int width, int height) {
        int sample = 1;
        while (Math.max(width / sample, height / sample) > 1600) {
            sample *= 2;
        }
        return sample;
    }
}
