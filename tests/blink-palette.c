// clang tests/blink-palette.c -o /tmp/test-palette && /tmp/test-palette
#include "../blink-palette.h"
#include <assert.h>
#include <stdlib.h>

static int rgb(int rate) {
    BlinkColor c = blinkColor(rate);
    return c.r << 16 | c.g << 8 | c.b;
}

int main(void) {
    assert(rgb(-1) == rgb(0));
    assert(rgb(0) == 0xee4042);
    assert(rgb(10) == 0xe8af18);
    assert(rgb(15) == 0x24b959);
    assert(rgb(26) == 0x0db1af);
    assert(rgb(33) == 0x3d84f8);
    assert(rgb(40) == 0xa259ff);
    assert(rgb(90) == rgb(40));
    for (int i = 1; i <= 40; ++i) {
        assert((rgb(i) == rgb(i-1)) == (i > 15 && i <= 20));
        BlinkColor a = blinkColor(i-1), b = blinkColor(i);
        assert(abs(b.r-a.r) <= 40 && abs(b.g-a.g) <= 40 && abs(b.b-a.b) <= 40);
    }
}
