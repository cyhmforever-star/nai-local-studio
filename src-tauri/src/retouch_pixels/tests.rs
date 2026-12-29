use super::{selection::Crop, *};
use crate::{
    domain::CharacterPosition,
    metadata::{embed_png_text_chunks, embed_stealth_pnginfo, extract_raw_metadata},
};
use image::{ImageBuffer, Rgba};

fn selection(width: u32, height: u32, paint: Vec<[u32; 2]>) -> Selection {
    Selection {
        width,
        height,
        paint,
        protect: vec![],
    }
}

fn rect(stride: u32, x: u32, y: u32, width: u32, height: u32) -> Vec<[u32; 2]> {
    (y..y + height)
        .map(|row| [row * stride + x, width])
        .collect()
}

fn png(image: RgbaImage) -> Vec<u8> {
    encode(&DynamicImage::ImageRgba8(image)).unwrap()
}

fn solid(width: u32, height: u32, rgba: [u8; 4]) -> Vec<u8> {
    png(RgbaImage::from_pixel(width, height, Rgba(rgba)))
}

fn read(bytes: &[u8]) -> RgbaImage {
    image::load_from_memory(bytes).unwrap().into_rgba8()
}

#[test]
fn invalid_or_empty_masks_fail_preflight_including_after_latent_sampling() {
    for paint in [
        vec![],
        vec![[0, 0]],
        vec![[0, 2], [1, 3]],
        vec![[64, 1], [3, 4]],
        vec![[4096, 1]],
        vec![[u32::MAX, 2]],
        vec![[64, u32::MAX]],
        vec![[0, 1]; 262_145],
    ] {
        assert!(plan(&selection(64, 64, paint), true).is_err());
    }
    for (w, h) in [
        (0, 64),
        (64, 0),
        (65_537, 1),
        (4097, 4096),
        (u32::MAX, u32::MAX),
    ] {
        assert!(plan(&selection(w, h, vec![[0, 1]]), true).is_err());
    }
    let mut mask = selection(64, 64, vec![[0, 4096]]);
    mask.protect = vec![[0, 4096]];
    assert!(plan(&mask, false).is_err());
    mask.protect = vec![[4095, 2]];
    assert!(plan(&mask, false).is_err());
    let dot = selection(64, 64, vec![[0, 1]]);
    assert!(plan(&dot, false).is_err());
    assert!(plan(&dot, true).is_ok());
}

#[test]
fn sampled_mask_is_binary_and_uses_protection_before_nearest_cell_expansion() {
    let mut s = selection(64, 64, vec![[4 * 64 + 4, 9], [60 * 64 + 60, 4]]);
    s.protect = vec![[4 * 64 + 12, 1]];
    let prepared = prepare(&solid(64, 64, [0; 4]), &s, false, true).unwrap();
    let wire = read(&prepared.mask);
    assert_eq!(wire.dimensions(), (64, 64));
    for (x, y, p) in wire.enumerate_pixels() {
        let v = if (x < 8 && y < 8) || (x >= 56 && y >= 56) {
            255
        } else {
            0
        };
        assert_eq!(p.0, [v, v, v, 255]);
    }
}

#[test]
fn strict_keeps_every_unselected_rgba_byte_including_stealth_and_protected_holes() {
    let original = RgbaImage::from_fn(64, 64, |x, y| {
        let alpha = [0, 1, 127, 128, 254, 255][(y % 6) as usize];
        Rgba([x as u8, y as u8, 89, alpha])
    });
    let source = embed_stealth_pnginfo(&original, r#"{"Comment":"source"}"#).unwrap();
    let before = read(&source);
    let replacement = [229, 1, 51, 128];
    let patch = solid(64, 64, replacement);
    let mut s = selection(64, 64, rect(64, 22, 12, 32, 42));
    s.protect = rect(64, 32, 17, 8, 13);
    let result = composite(&source, &patch, &s, false, false).unwrap();
    let after = read(&result);
    for (x, y, p) in after.enumerate_pixels() {
        if !(22..54).contains(&x)
            || !(12..54).contains(&y)
            || ((32..40).contains(&x) && (17..30).contains(&y))
        {
            assert_eq!(p, before.get_pixel(x, y), "changed ({x}, {y})");
        }
    }
    assert_eq!(after.get_pixel(44, 34).0, replacement);
    // The invisible blue source must not tint this red translucent edge.
    assert_eq!(after.get_pixel(22, 12).0, [229, 1, 51, 85]);
    assert_eq!(
        result,
        composite(&source, &patch, &s, false, false).unwrap()
    );
}

#[test]
fn natural_blend_matches_the_eight_pixel_preview_and_never_crosses_a_row_boundary() {
    let source = solid(64, 64, [0, 0, 0, 255]);
    let patch = solid(64, 64, [225, 0, 0, 255]);
    let mut s = selection(64, 64, vec![[8 * 64, 3], [20 * 64 + 20, 1], [4095, 1]]);
    s.protect = vec![[8 * 64 + 1, 2], [21 * 64 + 20, 1]];
    let after = read(&composite(&source, &patch, &s, false, true).unwrap());
    for (x, y, p) in after.enumerate_pixels() {
        let d = [(0, 8), (20, 20), (63, 63)]
            .into_iter()
            .map(|(a, b)| x.abs_diff(a).max(y.abs_diff(b)))
            .min()
            .unwrap();
        let protected = y == 8 && (1..=2).contains(&x) || (x, y) == (20, 21);
        let red = if protected {
            0
        } else {
            25 * 9u32.saturating_sub(d)
        };
        assert_eq!(p.0, [red as u8, 0, 0, 255], "at ({x}, {y})");
    }
}

#[test]
fn focused_blend_keeps_protected_translucent_pixels_and_measures_from_effective_paint() {
    let original = RgbaImage::from_fn(253, 247, |x, y| {
        Rgba([0, x as u8, y as u8, [0, 1, 120, 254, 255][x as usize % 5]])
    });
    let mut s = selection(253, 247, rect(253, 198, 149, 6, 8));
    // Half of the proposed accessory and part of the outer band are an eye.
    // A previously protected location cannot seed a new band of its own.
    s.protect = rect(253, 201, 145, 3, 16);
    let patch = solid(1024, 1024, [235, 30, 90, 127]);
    let bytes = composite(&png(original.clone()), &patch, &s, true, true).unwrap();
    let after = read(&bytes);
    for (x, y, pixel) in after.enumerate_pixels() {
        let protected = (201..204).contains(&x) && (145..161).contains(&y);
        let in_band = (190..209).contains(&x) && (141..165).contains(&y);
        assert_eq!(
            pixel != original.get_pixel(x, y),
            in_band && !protected,
            "wrong transition at ({x}, {y})",
        );
    }
}

#[test]
fn focus_matches_preview_geometry_and_projects_character_centres_after_clamping() {
    // Same source coordinates as the mask editor tests, with an additional
    // brushed pixel near the other subject that was subsequently protected.
    let mut runs = rect(320, 215, 81, 36, 36);
    runs.insert(0, [0, 1]);
    let mut s = selection(320, 284, runs);
    s.protect = vec![[0, 1]];
    let p = plan(&s, true).unwrap();
    assert_eq!(
        p.crop,
        Crop {
            x: 169,
            y: 35,
            width: 128,
            height: 128
        }
    );
    assert_eq!((p.width, p.height), (1024, 1024));
    assert_eq!(
        p.map_position(CharacterPosition {
            x: 233. / 320.,
            y: 99. / 284.
        }),
        CharacterPosition { x: 0.5, y: 0.5 }
    );
    assert_eq!(
        p.map_position(CharacterPosition { x: 0.1, y: 0.8 }),
        CharacterPosition { x: 0., y: 1. }
    );
    let dot = selection(320, 284, vec![[320 * 284 - 1, 1]]);
    assert_eq!(
        plan(&dot, true).unwrap().crop,
        Crop {
            x: 192,
            y: 156,
            width: 128,
            height: 128
        }
    );
}

#[test]
fn focus_resizes_and_pastes_at_the_same_offset_without_replacing_its_context() {
    let original = RgbaImage::from_fn(320, 284, |x, y| Rgba([x as u8, y as u8, 43, 255]));
    let s = selection(320, 284, rect(320, 215, 81, 36, 36));
    let source = png(original.clone());
    let prepared = prepare(&source, &s, true, true).unwrap();
    let wire = read(&prepared.image);
    let mask = read(&prepared.mask);
    assert_eq!(wire.dimensions(), (1024, 1024));
    assert_eq!(wire.dimensions(), mask.dimensions());
    let mid = wire.get_pixel(512, 512);
    assert!(mid[0].abs_diff(233) <= 1 && mid[1].abs_diff(99) <= 1);
    assert_eq!(mask.get_pixel(367, 368)[0], 0);
    assert_eq!(mask.get_pixel(368, 368)[0], 255);
    assert_eq!(mask.get_pixel(655, 655)[0], 255);
    assert_eq!(mask.get_pixel(656, 655)[0], 0);
    let replacement = png(RgbaImage::from_fn(1024, 1024, |x, y| {
        Rgba([
            if x < 512 { 250 } else { 50 },
            if y < 512 { 225 } else { 25 },
            0,
            255,
        ])
    }));
    let after = read(&composite(&source, &replacement, &s, true, false).unwrap());
    assert_eq!(after.dimensions(), (320, 284));
    for (x, y, p) in after.enumerate_pixels() {
        if !(215..251).contains(&x) || !(81..117).contains(&y) {
            assert_eq!(p, original.get_pixel(x, y), "changed ({x}, {y})");
        }
    }
    for (x, y, red, green) in [
        (224, 90, 250, 225),
        (242, 90, 50, 225),
        (224, 108, 250, 25),
        (242, 108, 50, 25),
    ] {
        let actual = after.get_pixel(x, y);
        assert!(actual[0].abs_diff(red) <= 1 && actual[1].abs_diff(green) <= 1);
    }
}

#[test]
fn wire_copy_removes_text_stealth_and_transparent_rgb_without_flattening_the_original() {
    let mut image = RgbaImage::from_pixel(64, 64, Rgba([50, 100, 200, 255]));
    image.put_pixel(63, 63, Rgba([9, 8, 7, 0]));
    let source = embed_stealth_pnginfo(&image, r#"{"Comment":"secret"}"#).unwrap();
    let source = embed_png_text_chunks(&source, &[("Comment", "private")]).unwrap();
    let s = selection(64, 64, vec![[0, 4096]]);
    let wire = prepare(&source, &s, false, true).unwrap();
    assert!(extract_raw_metadata(&wire.image).is_err());
    assert!(extract_raw_metadata(&wire.mask).is_err());
    let rgba = read(&wire.image);
    assert_eq!(rgba.get_pixel(63, 63).0, [0; 4]);
    assert!(rgba.pixels().take(4095).all(|p| p[3] == 255));
    let flat = prepare(&source, &s, false, false).unwrap();
    assert_eq!(read(&flat.image).get_pixel(63, 63).0, [255; 4]);
    assert_eq!(read(&source).get_pixel(63, 63).0, [9, 8, 7, 0]);
    assert_eq!(extract_raw_metadata(&source).unwrap()["Comment"], "private");
}

#[test]
fn rejects_a_replaced_source_or_incorrect_response_without_stretching_to_fit() {
    let s = selection(64, 64, vec![[0, 4096]]);
    let original = solid(64, 64, [0; 4]);
    let wrong = solid(64, 65, [0; 4]);
    assert!(prepare(&wrong, &s, false, true).is_err());
    assert!(composite(&original, &wrong, &s, false, false).is_err());
    assert!(composite(&wrong, &original, &s, false, false).is_err());
    assert!(composite(&original, &original, &s, true, false).is_err());
    assert!(composite(&original, &original[..32], &s, false, false).is_err());
}

#[test]
fn rejects_rotated_pngs_even_when_the_shape_is_square() {
    use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder};
    // TIFF IFD0 Orientation = 6. The editor and raw pixel coordinates
    // would disagree despite both reporting the same square dimensions.
    let exif = b"II\x2a\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0";
    let mut bytes = Vec::new();
    let mut encoder = PngEncoder::new(&mut bytes);
    encoder.set_exif_metadata(exif.to_vec()).unwrap();
    encoder
        .write_image(&RgbaImage::new(64, 64), 64, 64, ExtendedColorType::Rgba8)
        .unwrap();
    let s = selection(64, 64, vec![[0, 4096]]);
    let original = solid(64, 64, [0; 4]);
    assert!(prepare(&bytes, &s, false, true).is_err());
    assert!(composite(&original, &bytes, &s, false, true).is_err());
}

#[test]
fn residual_low_bits_cannot_survive_a_wire_copy_with_a_broken_stealth_header() {
    let mut a = RgbaImage::from_fn(128, 1, |x, _| Rgba([5, 6, 7, (x * 2) as u8]));
    let mut b = a.clone();
    for pixel in b.pixels_mut() {
        pixel[3] |= 1;
    }
    clean_wire_copy(&mut a);
    clean_wire_copy(&mut b);
    assert_eq!(a, b);
    assert_eq!(a.get_pixel(0, 0).0, [0; 4]);
    assert_eq!(a.get_pixel(127, 0).0, [5, 6, 7, 255]);
}

#[test]
fn imported_sixteen_bit_pixels_remain_lossless_outside_the_mask() {
    let base = Rgba([85u16, 257, 4444, 65534]);
    let image = DynamicImage::ImageRgba16(ImageBuffer::from_pixel(64, 64, base));
    let s = selection(64, 64, rect(64, 16, 16, 32, 32));
    let replacement = solid(64, 64, [255, 100, 0, 255]);
    let result = composite(&encode(&image).unwrap(), &replacement, &s, false, false).unwrap();
    let output = image::load_from_memory(&result).unwrap();
    let pixels = output.as_rgba16().unwrap();
    assert_eq!(*pixels.get_pixel(15, 16), base);
    assert_eq!(pixels.get_pixel(32, 32).0, [65535, 25700, 0, 65535]);
}

#[test]
fn large_and_nonstandard_sizes_have_bounded_grid_aligned_quotes() {
    for (w, h, focus, size) in [
        (832, 1216, false, (832, 1216)),
        (832, 1216, true, (832, 1216)),
        (320, 284, false, (320, 320)),
        (2048, 2048, false, (1728, 1728)),
        (1, 65536, true, (64, 16384)),
    ] {
        let p = plan(&selection(w, h, vec![[0, w * h]]), focus).unwrap();
        assert_eq!((p.width, p.height), size);
    }
}
