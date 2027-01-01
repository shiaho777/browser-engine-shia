use resvg::{tiny_skia, usvg};
use svgtypes::{Align, AspectRatio, Length, LengthUnit, ViewBox};
use std::sync::Arc;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct SvgFontFace(usvg::fontdb::FaceInfo);

#[wasm_bindgen]
pub fn load_svg_font(bytes: &[u8], index: u32, family: &str) -> Option<SvgFontFace> {
    let mut db = usvg::fontdb::Database::new();
    db.load_font_data(bytes.to_vec());
    let mut face = db.faces().find(|face| face.index == index)?.clone();
    face.families.insert(0, (family.to_owned(), usvg::fontdb::Language::English_UnitedStates));
    Some(SvgFontFace(face))
}

#[wasm_bindgen]
pub struct SvgFontDatabase(Arc<usvg::fontdb::Database>);

#[wasm_bindgen]
impl SvgFontDatabase {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self(Arc::new(usvg::fontdb::Database::new()))
    }

    pub fn add(&mut self, font: &SvgFontFace) {
        Arc::make_mut(&mut self.0).push_face_info(font.0.clone());
    }
}

#[wasm_bindgen]
pub struct SvgRaster {
    #[wasm_bindgen(readonly)]
    pub intrinsic_width: u32,
    #[wasm_bindgen(readonly)]
    pub intrinsic_height: u32,
    #[wasm_bindgen(readonly)]
    pub intrinsic_aspect_ratio: f64,
    #[wasm_bindgen(readonly)]
    pub relative_width: bool,
    #[wasm_bindgen(readonly)]
    pub relative_height: bool,
    #[wasm_bindgen(readonly)]
    pub width: u32,
    #[wasm_bindgen(readonly)]
    pub height: u32,
    pixels: Vec<u8>,
}

#[wasm_bindgen]
impl SvgRaster {
    pub fn into_pixels(self) -> Vec<u8> {
        self.pixels
    }
}

fn raster_size(width: f64, height: f64) -> Option<(u32, u32)> {
    if !(1.0..=8192.0).contains(&width)
        || !(1.0..=8192.0).contains(&height)
        || width * height > 16_777_216.0
    {
        return None;
    }
    Some((width as u32, height as u32))
}

fn absolute_length(length: Option<Length>, dpi: f64, font_size: f64) -> Option<f64> {
    let length = length?;
    let factor = match length.unit {
        LengthUnit::None | LengthUnit::Px => 1.0,
        LengthUnit::In => dpi,
        LengthUnit::Cm => dpi / 2.54,
        LengthUnit::Mm => dpi / 25.4,
        LengthUnit::Pt => dpi / 72.0,
        LengthUnit::Pc => dpi / 6.0,
        LengthUnit::Em => font_size,
        LengthUnit::Ex => font_size / 2.0,
        LengthUnit::Percent => return None,
    };
    let size = length.number * factor;
    (size.is_finite() && size >= 0.0).then_some(size)
}

fn view_box_transform(
    view: ViewBox,
    aspect: AspectRatio,
    width: f64,
    height: f64,
) -> tiny_skia::Transform {
    let sx = width / view.w;
    let sy = height / view.h;
    let (sx, sy) = if aspect.align == Align::None {
        (sx, sy)
    } else {
        let scale = if aspect.slice { sx.max(sy) } else { sx.min(sy) };
        (scale, scale)
    };
    let horizontal = match aspect.align {
        Align::XMidYMin | Align::XMidYMid | Align::XMidYMax => 0.5,
        Align::XMaxYMin | Align::XMaxYMid | Align::XMaxYMax => 1.0,
        _ => 0.0,
    };
    let vertical = match aspect.align {
        Align::XMinYMid | Align::XMidYMid | Align::XMaxYMid => 0.5,
        Align::XMinYMax | Align::XMidYMax | Align::XMaxYMax => 1.0,
        _ => 0.0,
    };
    tiny_skia::Transform::from_row(
        sx as f32,
        0.0,
        0.0,
        sy as f32,
        ((width - view.w * sx) * horizontal - view.x * sx) as f32,
        ((height - view.h * sy) * vertical - view.y * sy) as f32,
    )
}

fn relative_scale(length: Option<Length>) -> f64 {
    match length {
        Some(length) if length.unit == LengthUnit::Percent && length.number > 0.0 => {
            100.0 / length.number
        }
        _ => 1.0,
    }
}

#[wasm_bindgen]
pub fn decode_svg(bytes: &[u8], scale: f64) -> Option<SvgRaster> {
    decode_svg_viewport(bytes, scale, None, None)
}

#[wasm_bindgen]
pub fn decode_svg_at(bytes: &[u8], scale: f64, width: f64, height: f64) -> Option<SvgRaster> {
    decode_svg_viewport(bytes, scale, Some((width, height)), None)
}

#[wasm_bindgen]
pub fn measure_svg(bytes: &[u8], id: &str, width: f32, height: f32) -> Option<Vec<f32>> {
    measure_svg_inner(bytes, id, width, height, None)
}

#[wasm_bindgen]
pub fn measure_svg_with_fonts(bytes: &[u8], id: &str, width: f32, height: f32, fonts: &SvgFontDatabase) -> Option<Vec<f32>> {
    measure_svg_inner(bytes, id, width, height, Some(fonts))
}

#[wasm_bindgen]
pub fn decode_svg_with_fonts(bytes: &[u8], scale: f64, fonts: &SvgFontDatabase) -> Option<SvgRaster> {
    decode_svg_viewport(bytes, scale, None, Some(fonts))
}

#[wasm_bindgen]
pub fn decode_svg_at_with_fonts(bytes: &[u8], scale: f64, width: f64, height: f64, fonts: &SvgFontDatabase) -> Option<SvgRaster> {
    decode_svg_viewport(bytes, scale, Some((width, height)), Some(fonts))
}

fn measure_svg_inner(bytes: &[u8], id: &str, width: f32, height: f32, fonts: Option<&SvgFontDatabase>) -> Option<Vec<f32>> {
    let mut options = usvg::Options {
        font_size: 16.0,
        default_size: tiny_skia::Size::from_wh(width, height)?,
        image_href_resolver: usvg::ImageHrefResolver {
            resolve_data: usvg::ImageHrefResolver::default_data_resolver(),
            resolve_string: Box::new(|_, _| None),
        },
        ..usvg::Options::default()
    };
    if let Some(fonts) = fonts {
        options.fontdb = fonts.0.clone();
    }
    let tree = usvg::Tree::from_data(bytes, &options).ok()?;
    let (local, absolute) = if id.is_empty() {
        (tree.root().bounding_box()?, tree.root().abs_bounding_box()?)
    } else if let Some(node) = tree.node_by_id(id) {
        (node.bounding_box()?, node.abs_bounding_box()?)
    } else {
        text_span_bounds(tree.root(), id)?
    };
    Some(vec![local.x(), local.y(), local.width(), local.height(),
        absolute.x(), absolute.y(), absolute.width(), absolute.height()])
}

fn text_span_bounds(group: &usvg::Group, id: &str) -> Option<(tiny_skia::Rect, tiny_skia::Rect)> {
    for node in group.children() {
        let bounds = match node {
            usvg::Node::Group(child) => text_span_bounds(child, id),
            usvg::Node::Text(text) => text.span_bounding_boxes(id),
            _ => None,
        };
        if bounds.is_some() {
            return bounds;
        }
    }
    None
}

fn decode_svg_viewport(
    bytes: &[u8],
    scale: f64,
    viewport: Option<(f64, f64)>,
    fonts: Option<&SvgFontDatabase>,
) -> Option<SvgRaster> {
    let source = std::str::from_utf8(bytes).ok()?;
    let xml = usvg::roxmltree::Document::parse_with_options(
        source,
        usvg::roxmltree::ParsingOptions {
            allow_dtd: true,
            ..Default::default()
        },
    )
    .ok()?;
    let root = xml.root_element();
    if !root.has_tag_name(("http://www.w3.org/2000/svg", "svg")) {
        return None;
    }
    let mut options = usvg::Options {
        font_size: 16.0,
        image_href_resolver: usvg::ImageHrefResolver {
            resolve_data: usvg::ImageHrefResolver::default_data_resolver(),
            resolve_string: Box::new(|_, _| None),
        },
        ..usvg::Options::default()
    };
    if let Some(fonts) = fonts {
        options.fontdb = fonts.0.clone();
    }
    let dpi = f64::from(options.dpi);
    let font_size = absolute_length(
        root.attribute("font-size")
            .and_then(|value| value.parse().ok()),
        dpi,
        16.0,
    )
    .unwrap_or(16.0);
    let width = root
        .attribute("width")
        .and_then(|value| value.parse::<Length>().ok())
        .filter(|value| value.number >= 0.0);
    let height = root
        .attribute("height")
        .and_then(|value| value.parse::<Length>().ok())
        .filter(|value| value.number >= 0.0);
    let view_box = root
        .attribute("viewBox")
        .and_then(|value| value.parse::<ViewBox>().ok())
        .filter(|view| view.w.is_finite() && view.h.is_finite() && view.w > 0.0 && view.h > 0.0);
    let aspect: AspectRatio = root
        .attribute("preserveAspectRatio")
        .and_then(|value| value.parse().ok())
        .unwrap_or_default();
    let ratio = view_box
        .filter(|_| aspect.align != Align::None)
        .map(|view| view.w / view.h);
    let mut natural_width = absolute_length(width, dpi, font_size);
    let mut natural_height = absolute_length(height, dpi, font_size);
    if view_box.is_some()
        && aspect.align == Align::None
        && (natural_width.is_none() || natural_height.is_none())
    {
        natural_width = None;
        natural_height = None;
    }
    if let Some(ratio) = ratio {
        match (natural_width, natural_height) {
            (Some(w), None) => natural_height = Some(w / ratio),
            (None, Some(h)) => natural_width = Some(h * ratio),
            _ => {}
        }
    }
    let relative_width = natural_width.is_none();
    let relative_height = natural_height.is_none();
    let default_width = ratio.map_or(300.0, |ratio| 300.0_f64.min(150.0 * ratio));
    let default_height = ratio.map_or(150.0, |ratio| 150.0_f64.min(300.0 / ratio));
    let natural_width = natural_width.unwrap_or(default_width);
    let natural_height = natural_height.unwrap_or(default_height);
    if natural_width == 0.0 || natural_height == 0.0 {
        return Some(SvgRaster {
            intrinsic_width: natural_width.round() as u32,
            intrinsic_height: natural_height.round() as u32,
            intrinsic_aspect_ratio: ratio.unwrap_or(0.0),
            relative_width,
            relative_height,
            width: 1,
            height: 1,
            pixels: vec![0; 4],
        });
    }
    let (render_width, render_height) = viewport.unwrap_or((natural_width, natural_height));
    raster_size(render_width.ceil(), render_height.ceil())?;
    let relative_sx = relative_scale(width);
    let relative_sy = relative_scale(height);
    options.default_size = tiny_skia::Size::from_wh(render_width as f32, render_height as f32)?;
    let tree = usvg::Tree::from_xmltree(&xml, &options).ok()?;
    let (intrinsic_width, intrinsic_height) = raster_size(
        natural_width.round().max(1.0),
        natural_height.round().max(1.0),
    )?;
    let scale = if scale.is_finite() {
        scale.max(1.0)
    } else {
        1.0
    };
    let (width, height, scale) = match raster_size(
        (render_width * scale).ceil(),
        (render_height * scale).ceil(),
    ) {
        Some((width, height)) => (width, height, scale as f32),
        None => {
            let (width, height) = raster_size(render_width.ceil(), render_height.ceil())?;
            (width, height, 1.0)
        }
    };
    let mut transform = tiny_skia::Transform::from_scale(scale, scale);
    if let Some(view) = view_box {
        let original_size = tree.size();
        let previous = view_box_transform(
            view,
            aspect,
            f64::from(original_size.width()),
            f64::from(original_size.height()),
        );
        let next = view_box_transform(view, aspect, render_width, render_height);
        transform = transform.pre_concat(next).pre_concat(previous.invert()?);
    } else {
        let sx = if relative_width {
            relative_sx
        } else {
            render_width / natural_width
        };
        let sy = if relative_height {
            relative_sy
        } else {
            render_height / natural_height
        };
        transform = transform.pre_concat(tiny_skia::Transform::from_scale(sx as f32, sy as f32));
    }
    let mut frame = tiny_skia::Pixmap::new(width, height)?;
    resvg::render(&tree, transform, &mut frame.as_mut());
    Some(SvgRaster {
        intrinsic_width,
        intrinsic_height,
        intrinsic_aspect_ratio: if relative_width && relative_height {
            ratio.unwrap_or(0.0)
        } else {
            0.0
        },
        relative_width,
        relative_height,
        width,
        height,
        pixels: frame.take_demultiplied(),
    })
}

#[wasm_bindgen]
pub fn svg_path_metrics(data: &str, distance: f64) -> Option<Vec<f64>> {
    use kurbo::{BezPath, ParamCurve, ParamCurveArclen, Point};
    use svgtypes::{SimplePathSegment::*, SimplifyingPathParser};
    let mut path = BezPath::new();
    let mut start = None;
    for segment in SimplifyingPathParser::from(data).map_while(Result::ok) {
        match segment {
            MoveTo { x, y } => {
                start.get_or_insert(Point::new(x, y));
                path.move_to((x, y));
            }
            LineTo { x, y } => path.line_to((x, y)),
            Quadratic { x1, y1, x, y } => path.quad_to((x1, y1), (x, y)),
            CurveTo { x1, y1, x2, y2, x, y } => path.curve_to((x1, y1), (x2, y2), (x, y)),
            ClosePath => path.close_path(),
        }
    }
    let mut point = start?;
    let mut total = 0.0;
    if !path.is_finite() {
        return None;
    }
    for segment in path.segments() {
        let length = segment.arclen(1e-5);
        if !length.is_finite() {
            return None;
        }
        if distance > total {
            point = if distance >= total + length {
                segment.end()
            } else {
                segment.eval(segment.inv_arclen(distance - total, 1e-5))
            };
        }
        total += length;
    }
    Some(vec![total, point.x, point.y])
}
