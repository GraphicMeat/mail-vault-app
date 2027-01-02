// Pixels out of the bytes of a picture file, by the system's own decoders (WebP, PNG, JPEG, HEIC, GIF and the rest).
#import "macparts.h"
#import <ImageIO/ImageIO.h>

/// Writes straight-alpha sRGB RGBA, at most `side` wide and high, and its size into `size`. 0: no picture, or `cap` is too small.
uint64_t macparts_picture(const uint8_t *bytes, size_t len, uint32_t side, uint32_t *size, size_t size_len, uint8_t *out, size_t cap) {
    if (size_len < 2 || !len || !side) return 0;
    @autoreleasepool {
        NSData *data = [NSData dataWithBytesNoCopy:(void *)bytes length:len freeWhenDone:NO];
        CGImageSourceRef source = CGImageSourceCreateWithData((__bridge CFDataRef)data, NULL);
        if (!source) return 0;
        NSDictionary *how = @{ (id)kCGImageSourceCreateThumbnailFromImageAlways: @YES, (id)kCGImageSourceCreateThumbnailWithTransform: @YES,
                               (id)kCGImageSourceThumbnailMaxPixelSize: @(side), (id)kCGImageSourceShouldCache: @NO };
        CGImageRef image = CGImageSourceCreateThumbnailAtIndex(source, 0, (__bridge CFDictionaryRef)how);
        CFRelease(source);
        if (!image) return 0;
        size_t w = CGImageGetWidth(image), h = CGImageGetHeight(image), need = w * h * 4;
        CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
        CGContextRef to = NULL;
        if (need && need <= cap) {
            memset(out, 0, need);
            to = CGBitmapContextCreate(out, w, h, 8, w * 4, space, (CGBitmapInfo)kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
        }
        CGColorSpaceRelease(space);
        if (!to) { CGImageRelease(image); return 0; }
        CGContextDrawImage(to, CGRectMake(0, 0, w, h), image);
        CGContextRelease(to);
        CGImageRelease(image);
        for (size_t i = 0; i < need; i += 4) {
            uint32_t a = out[i + 3];
            if (a && a < 255) for (int c = 0; c < 3; c++) { uint32_t x = (out[i + c] * 255u + a / 2) / a; out[i + c] = x > 255 ? 255 : (uint8_t)x; }
        }
        size[0] = (uint32_t)w; size[1] = (uint32_t)h;
        return need;
    }
}
