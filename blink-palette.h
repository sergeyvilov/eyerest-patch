#pragma once
#include <stdint.h>

typedef struct { uint8_t r, g, b; } BlinkColor;

// The menu reports whole blinks/min. Interpolate between saturated stops
// so the small icon doesn't turn grey between green and violet.
static inline BlinkColor blinkColor(int rate) {
    static const struct { int rate; BlinkColor color; } stops[] = {
        { 0, {238,  64,  66}},
        { 6, {249, 123,  36}},
        {10, {232, 175,  24}},
        {15, { 36, 185,  89}},
        {20, { 36, 185,  89}},
        {26, { 13, 177, 175}},
        {33, { 61, 132, 248}},
        {40, {162,  89, 255}},
    };
    if (rate <= 0) return stops[0].color;
    const int last = sizeof(stops) / sizeof(stops[0]) - 1;
    for (int i = 1; i <= last; i++) {
        if (rate > stops[i].rate) continue;
        BlinkColor a = stops[i-1].color, b = stops[i].color;
        double t = (double)(rate - stops[i-1].rate) / (stops[i].rate - stops[i-1].rate);
        return (BlinkColor){a.r + t * (b.r - a.r) + 0.5,
                            a.g + t * (b.g - a.g) + 0.5,
                            a.b + t * (b.b - a.b) + 0.5};
    }
    return stops[last].color;
}
