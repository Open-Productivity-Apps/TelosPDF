//! Surgical Edit-PDF regression: deleting, moving or adding one object must
//! leave every other pixel of the page alone — including CMYK colours,
//! which PDFium's content regeneration turns black.
//! Requires `cargo xtask fetch-pdfium`.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use lopdf::{Document, Object, Stream, dictionary};
use telos_doc::{ObjectEdit, TelosDocument};
use telos_render::{PageObjectInfo, Renderer};

fn renderer() -> &'static Renderer {
    static RENDERER: OnceLock<Renderer> = OnceLock::new();
    RENDERER.get_or_init(|| Renderer::new().expect("run `cargo xtask fetch-pdfium`"))
}

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join("telos-content-edit");
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join(name);
    renderer().forget(&path);
    path
}

/// CMYK fills, a chained text run ("Hello" + " World"), and a lone run.
/// Objects: 0 rect, 1 "Hello", 2 " World", 3 triangle, 4 "Alone".
fn fixture() -> PathBuf {
    let mut doc = Document::with_version("1.7");
    let pages_id = doc.new_object_id();
    let font_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Courier",
        "FirstChar" => 32,
        "LastChar" => 126,
        "Widths" => (32..=126).map(|_| Object::Integer(600)).collect::<Vec<_>>(),
    });
    let content = b"q 0.1 0.04 0 0 k 50 600 200 100 re f Q\n\
        0 0 0 1 k BT /F1 12 Tf 60 650 Td (Hello) Tj ( World) Tj ET\n\
        q 0 0.5 1 0 k 300 600 m 400 700 l 400 600 l h f Q\n\
        BT /F1 12 Tf 60 500 Td (Alone) Tj ET\n";
    let content_id = doc.add_object(Stream::new(dictionary! {}, content.to_vec()));
    let page_id = doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "MediaBox" => vec![0.into(), 0.into(), 595.into(), 842.into()],
        "Contents" => content_id,
        "Resources" => dictionary! { "Font" => dictionary! { "F1" => font_id } },
    });
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => vec![page_id.into()],
            "Count" => 1,
        }),
    );
    let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
    doc.trailer.set("Root", catalog);
    let path = temp("fixture.pdf");
    doc.save(&path).unwrap();
    path
}

fn objects(path: &Path) -> Vec<PageObjectInfo> {
    renderer().page_objects(path, 0).unwrap()
}

fn close(a: (f32, f32, f32, f32), b: (f32, f32, f32, f32), dx: f32, dy: f32) -> bool {
    (a.0 + dx - b.0).abs() < 0.6
        && (a.1 + dy - b.1).abs() < 0.6
        && (a.2 - b.2).abs() < 0.6
        && (a.3 - b.3).abs() < 0.6
}

fn edited(src: &Path, name: &str, f: impl FnOnce(&mut TelosDocument)) -> PathBuf {
    let mut doc = TelosDocument::open(src).unwrap();
    f(&mut doc);
    let out = temp(name);
    doc.save_to(&out).unwrap();
    out
}

#[test]
fn surgical_delete_touches_nothing_else() {
    let src = fixture();
    let before = objects(&src);
    assert_eq!(
        before.iter().map(|o| o.kind.as_str()).collect::<Vec<_>>(),
        ["path", "text", "text", "path", "text"]
    );
    for victim in 0..before.len() {
        let out = edited(&src, &format!("del{victim}.pdf"), |d| {
            d.edit_page_object(0, victim as u32, ObjectEdit::Delete).unwrap()
        });
        let after = objects(&out);
        let mut expect = before.clone();
        expect.remove(victim);
        assert_eq!(after.len(), expect.len(), "delete {victim}");
        for (a, e) in after.iter().zip(&expect) {
            assert!(a.kind == e.kind && close(e.bounds, a.bounds, 0.0, 0.0), "delete {victim}: {a:?} vs {e:?}");
        }
        let stray = renderer()
            .pixels_changed_outside(&src, &out, 0, &[before[victim].bounds])
            .unwrap();
        assert_eq!(stray, 0, "delete {victim} changed other pixels");
    }
}

#[test]
fn pdfium_regeneration_blackens_cmyk() {
    // Why the surgical path exists: PDFium's own delete rewrites the stream
    // and drops CMYK colours. If this ever passes cleanly, PDFium fixed it.
    let src = fixture();
    let before = objects(&src);
    let out = temp("pdfium-del.pdf");
    renderer().delete_page_object(&src, 0, 4, &out).unwrap();
    let stray = renderer()
        .pixels_changed_outside(&src, &out, 0, &[before[4].bounds])
        .unwrap();
    assert!(stray > 1000, "expected PDFium to repaint CMYK fills, changed {stray}");
}

#[test]
fn surgical_move_keeps_chained_neighbours() {
    let src = fixture();
    let before = objects(&src);
    // "Hello" is followed by " World" without repositioning.
    let out = edited(&src, "move.pdf", |d| {
        d.edit_page_object(0, 1, ObjectEdit::Translate { dx: 10.0, dy: -20.0 }).unwrap()
    });
    let after = objects(&out);
    assert_eq!(after.len(), before.len());
    for (i, (b, a)) in before.iter().zip(&after).enumerate() {
        let (dx, dy) = if i == 1 { (10.0, -20.0) } else { (0.0, 0.0) };
        assert!(close(b.bounds, a.bounds, dx, dy), "object {i}: {b:?} → {a:?}");
    }
    let moved = (before[1].bounds.0 + 10.0, before[1].bounds.1 - 20.0, before[1].bounds.2, before[1].bounds.3);
    let stray = renderer()
        .pixels_changed_outside(&src, &out, 0, &[before[1].bounds, moved])
        .unwrap();
    assert_eq!(stray, 0);
}

fn png_with_alpha() -> Vec<u8> {
    let img = image::RgbaImage::from_fn(60, 30, |x, _| {
        if x < 30 { image::Rgba([20, 40, 160, 255]) } else { image::Rgba([0, 0, 0, 0]) }
    });
    let mut out = Vec::new();
    image::DynamicImage::ImageRgba8(img)
        .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
        .unwrap();
    out
}

#[test]
fn insert_and_replace_image_in_place() {
    let src = fixture();
    let before = objects(&src);
    let rect = (100.0, 300.0, 120.0, 60.0);
    let out = edited(&src, "insert.pdf", |d| d.insert_image(0, rect, &png_with_alpha(), 0.0).unwrap());
    let after = objects(&out);
    assert_eq!(after.len(), before.len() + 1);
    let img = after.last().unwrap();
    assert_eq!(img.kind, "image");
    assert!(close(img.bounds, rect, 0.0, 0.0), "{:?}", img.bounds);
    assert_eq!(renderer().pixels_changed_outside(&src, &out, 0, &[rect]).unwrap(), 0);

    // The transparent half shows the page behind it.
    let png = renderer().render_page_png(&out, 0, 595, 0).unwrap();
    let page = image::load_from_memory(&png).unwrap().to_rgb8();
    let px = |x: f32, y: f32| *page.get_pixel(x as u32, (842.0 - y) as u32);
    assert!(px(130.0, 330.0)[2] > 120 && px(130.0, 330.0)[0] < 60, "opaque half");
    assert_eq!(px(200.0, 330.0), image::Rgb([255, 255, 255]), "transparent half");

    let idx = img.index;
    let replaced = edited(&out, "replace.pdf", |d| {
        let jpeg = {
            let mut b = Vec::new();
            image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(40, 40, image::Rgb([200, 30, 30])))
                .write_to(&mut std::io::Cursor::new(&mut b), image::ImageFormat::Jpeg)
                .unwrap();
            b
        };
        d.replace_image_object(0, idx, &jpeg).unwrap()
    });
    let again = objects(&replaced);
    assert_eq!(again.len(), after.len());
    assert!(close(again.last().unwrap().bounds, rect, 0.0, 0.0));
    assert_eq!(renderer().pixels_changed_outside(&out, &replaced, 0, &[rect]).unwrap(), 0);
}

#[test]
fn inserted_image_rotates_about_its_centre() {
    let src = fixture();
    let rect = (100.0, 300.0, 120.0, 60.0);
    let centre = (160.0, 330.0);
    for (deg, (w, h)) in [(90.0, (60.0, 120.0)), (180.0, (120.0, 60.0)), (-90.0, (60.0, 120.0))] {
        let out = edited(&src, &format!("rot{deg}.pdf"), |d| d.insert_image(0, rect, &png_with_alpha(), deg).unwrap());
        let b = objects(&out).last().unwrap().bounds;
        assert!((b.2 - w).abs() < 0.6 && (b.3 - h).abs() < 0.6, "{deg}: {b:?}");
        assert!((b.0 + b.2 / 2.0 - centre.0).abs() < 0.6 && (b.1 + b.3 / 2.0 - centre.1).abs() < 0.6, "{deg}: {b:?}");
    }
    // 90° clockwise on screen: the opaque left half ends up on top.
    let out = temp("rot90.pdf");
    let png = renderer().render_page_png(&out, 0, 595, 0).unwrap();
    let page = image::load_from_memory(&png).unwrap().to_rgb8();
    let px = |x: f32, y: f32| *page.get_pixel(x as u32, (842.0 - y) as u32);
    assert!(px(160.0, 370.0)[2] > 120, "top half should be the opaque blue");
    assert_eq!(px(160.0, 290.0), image::Rgb([255, 255, 255]), "bottom half transparent");
}

#[test]
fn pdfium_fallback_rotates_the_same_way() {
    let src = fixture();
    let out = temp("pdfium-rot90.pdf");
    renderer()
        .add_image_object(&src, 0, 100.0, 300.0, 120.0, &png_with_alpha(), 90.0, &out)
        .unwrap();
    let b = objects(&out).last().unwrap().bounds;
    assert!((b.2 - 60.0).abs() < 0.6 && (b.3 - 120.0).abs() < 0.6, "{b:?}");
    assert!((b.0 + b.2 / 2.0 - 160.0).abs() < 0.6 && (b.1 + b.3 / 2.0 - 330.0).abs() < 0.6, "{b:?}");
    let png = renderer().render_page_png(&out, 0, 595, 0).unwrap();
    let page = image::load_from_memory(&png).unwrap().to_rgb8();
    let px = |x: f32, y: f32| *page.get_pixel(x as u32, (842.0 - y) as u32);
    assert!(px(160.0, 370.0)[2] > 120, "top half should be the opaque blue");
    assert_eq!(px(160.0, 290.0), image::Rgb([255, 255, 255]), "bottom half transparent");
}
