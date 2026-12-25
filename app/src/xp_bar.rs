use std::sync::OnceLock;

use serde::Deserialize;

const GEOMETRY_JSON: &str = include_str!("../ui/xp-bar.json");
const MIN_DIVIDERS: usize = 12;
const DIVIDER_DIP: f64 = 0.75;
const DIVIDER_DIP_FLOOR: f64 = 2.0;
const MAX_HIDDEN_DIVIDERS: usize = 2;
const MIN_AGREEMENT: f64 = 0.9;
const MIN_REFERENCE_COLUMNS: usize = 8;
const GOLD_WARMTH: f64 = 0.15;
const STRICT_GOLD_GREEN_OVER_BLUE: f64 = 1.08;
const GOLD_GREEN_MIN: f64 = 0.5;
const GOLD_GREEN_MAX: f64 = 1.02;
const GOLD_OVER_EMPTY: f64 = 2.0;
const GOLD_GREEN_MAX_OVER_REFERENCE: f64 = 1.35;
const EMPTY_UNDER_GOLD_GREEN: f64 = 0.5;
const TINTED_GOLD_GREEN_OVER_BLUE: f64 = 0.85;
const BOUNDARY_COLUMNS: usize = 24;
const BOUNDARY_AGREEMENT: f64 = 0.75;
const NEUTRAL_SPREAD: f64 = 0.12;
const EMPTY_RED_RANGE: (f64, f64) = (0.6, 1.6);
const TINTED_EMPTY_RED_RANGE: (f64, f64) = (1.1, 6.0);
const TINTED_EMPTY_RED_RANGE_UNREFERENCED: (f64, f64) = (1.1, 3.3);
const EMPTY_GREEN_LEAN: f64 = 0.06;
const START_LEVEL_RANGE: (f64, f64) = (0.88, 1.14);
const BLACK_LEVEL: u8 = 6;
const LEAD_SKIP: f64 = 3.0;
const LEAD_GREEN_OVER_START: f64 = 1.4;
const LEAD_GREEN_OVER_BLUE: f64 = 0.9;
const LEAD_CAP_OVER_START: f64 = 1.5;
const LEAD_CAP_PALE: f64 = 0.75;
const START_COLUMNS: usize = 8;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Geometry {
    design_height: f64,
    width: f64,
    center_offset: f64,
    segments: u32,
    fill_rows: [f64; 2],
    divider_rows: [f64; 2],
    upper_divider_rows: [f64; 2],
    divider_half_width: f64,
    fill_inset: f64,
}

fn geometry() -> Option<&'static Geometry> {
    static PARSED: OnceLock<Option<Geometry>> = OnceLock::new();
    PARSED
        .get_or_init(|| serde_json::from_str(GEOMETRY_JSON).ok())
        .as_ref()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
}

pub struct Strip<'a> {
    pub rect: Rect,
    pub bgra: &'a [u8],
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Outcome {
    Percent(f64),
    Full,
    Black,
    NotFound,
    Unsure,
}

struct Frame {
    scale: f64,
    zero: f64,
    pitch: f64,
}

impl Frame {
    fn predicted(geo: &Geometry, client_w: i32, client_h: i32) -> Self {
        let scale = f64::from(client_h) / geo.design_height;
        let bar = geo.width * scale;
        Self {
            scale,
            zero: f64::from(client_w) / 2.0 + geo.center_offset * scale - bar / 2.0,
            pitch: bar / f64::from(geo.segments),
        }
    }
}

pub fn strip_rect(client_w: i32, client_h: i32) -> Option<Rect> {
    let geo = geometry()?;
    if client_w < 64 || client_h < 64 {
        return None;
    }
    let frame = Frame::predicted(geo, client_w, client_h);
    let margin = frame.pitch / 2.0;
    let left = ((frame.zero - margin).floor() as i32).max(0);
    let right =
        ((frame.zero + frame.pitch * f64::from(geo.segments) + margin).ceil() as i32).min(client_w);
    let rows = ((geo.fill_rows[1] + 2.0) * frame.scale).ceil() as i32;
    let top = (client_h - rows).max(0);
    (right > left).then_some(Rect {
        left,
        top,
        width: right - left,
        height: client_h - top,
    })
}

impl Strip<'_> {
    fn rgb(&self, x: i32, y: i32) -> Option<[f64; 3]> {
        let col = x - self.rect.left;
        let row = y - self.rect.top;
        if col < 0 || row < 0 || col >= self.rect.width || row >= self.rect.height {
            return None;
        }
        let at = usize::try_from((row * self.rect.width + col) * 4).ok()?;
        let px = self.bgra.get(at..at + 3)?;
        Some([f64::from(px[2]), f64::from(px[1]), f64::from(px[0])])
    }

    fn mean_rgb(&self, x: i32, rows: &[i32]) -> Option<[f64; 3]> {
        let mut sum = [0.0; 3];
        for &y in rows {
            let px = self.rgb(x, y)?;
            for (total, value) in sum.iter_mut().zip(px) {
                *total += value;
            }
        }
        let count = rows.len() as f64;
        Some(sum.map(|total| total / count))
    }

    fn luma(&self, x: i32, rows: &[i32]) -> Option<f64> {
        self.mean_rgb(x, rows).map(|[r, g, b]| (r + g + b) / 3.0)
    }

    fn is_black(&self) -> bool {
        self.bgra
            .as_chunks::<4>()
            .0
            .iter()
            .all(|px| px[0] <= BLACK_LEVEL && px[1] <= BLACK_LEVEL && px[2] <= BLACK_LEVEL)
    }
}

fn rows_between(client_h: i32, scale: f64, band: [f64; 2]) -> Vec<i32> {
    let (near, far) = (band[0] * scale, band[1] * scale);
    let rows: Vec<i32> = (0..client_h)
        .filter(|&y| {
            let up = f64::from(client_h - y) - 0.5;
            up >= near - 1e-9 && up <= far + 1e-9
        })
        .collect();
    if rows.is_empty() {
        let middle = f64::from(client_h) - (near + far) / 2.0 - 0.5;
        vec![middle.round() as i32]
    } else {
        rows
    }
}

fn median(values: &mut [f64]) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    values.sort_by(f64::total_cmp);
    let mid = values.len() / 2;
    Some(if values.len().is_multiple_of(2) {
        f64::midpoint(values[mid - 1], values[mid])
    } else {
        values[mid]
    })
}

fn pixel_range(centre: f64, reach: f64) -> std::ops::RangeInclusive<i32> {
    ((centre - reach - 0.5).ceil() as i32)..=((centre + reach - 0.5).floor() as i32)
}

fn comb_shift(strip: &Strip<'_>, frame: &Frame, rows: &[i32], segments: u32) -> f64 {
    let reach = (12.0 * frame.scale).round() as i32;
    let side = (5.0 * frame.scale).max(3.0);
    let mut best = (f64::MIN, 0);
    for shift in -reach..=reach {
        let mut score = 0.0;
        for i in 1..segments {
            let centre = frame.zero + f64::from(i) * frame.pitch + f64::from(shift);
            let x = (centre - 0.5).round() as i32;
            let around = [
                (centre - side - 0.5).round() as i32,
                (centre + side - 0.5).round() as i32,
            ];
            if let (Some(mid), Some(a), Some(b)) = (
                strip.luma(x, rows),
                strip.luma(around[0], rows),
                strip.luma(around[1], rows),
            ) {
                score += f64::midpoint(a, b) - mid;
            }
        }
        if score > best.0 {
            best = (score, shift);
        }
    }
    f64::from(best.1)
}

fn divider_row_choices(geo: &Geometry, client_h: i32, scale: f64) -> [Vec<i32>; 3] {
    let lower = rows_between(client_h, scale, geo.divider_rows);
    let upper = rows_between(client_h, scale, geo.upper_divider_rows);
    let mut both = [lower.as_slice(), upper.as_slice()].concat();
    both.sort_unstable();
    both.dedup();
    [lower, both, upper]
}

fn find_dividers(
    strip: &Strip<'_>,
    frame: &Frame,
    geo: &Geometry,
    rows: &[i32],
) -> Option<(Frame, Vec<u32>)> {
    let shift = comb_shift(strip, frame, rows, geo.segments);
    let reach = (3.0 * frame.scale).max(2.0);
    let mut found: Vec<(f64, f64)> = Vec::new();
    for i in 1..geo.segments {
        let centre = frame.zero + f64::from(i) * frame.pitch + shift;
        let mut ring: Vec<f64> = pixel_range(centre, 10.0 * frame.scale)
            .filter(|&x| (f64::from(x) + 0.5 - centre).abs() > 4.0 * frame.scale)
            .filter_map(|x| strip.luma(x, rows))
            .collect();
        let Some(base) = median(&mut ring) else {
            continue;
        };
        let window: Vec<(f64, f64)> = pixel_range(centre, reach)
            .filter_map(|x| strip.luma(x, rows).map(|l| (f64::from(x) + 0.5, l)))
            .collect();
        let trough = window.iter().map(|&(_, l)| l).fold(f64::MAX, f64::min);
        if trough > base * DIVIDER_DIP || base - trough < DIVIDER_DIP_FLOOR {
            continue;
        }
        let half = f64::midpoint(base, trough);
        let (weighted, total) = window
            .iter()
            .map(|&(x, l)| (x, (half - l).max(0.0)))
            .fold((0.0, 0.0), |(wx, w), (x, weight)| {
                (wx + x * weight, w + weight)
            });
        if total > 0.0 {
            found.push((f64::from(i), weighted / total));
        }
    }
    let tolerance = 1.0 + 0.5 * frame.scale;
    let mut fit = line_fit(&found)?;
    found.retain(|&(i, x)| (x - (fit.0 + fit.1 * i)).abs() <= tolerance);
    fit = line_fit(&found)?;
    let worst = found
        .iter()
        .map(|&(i, x)| (x - (fit.0 + fit.1 * i)).abs())
        .fold(0.0, f64::max);
    let bar = frame.pitch * f64::from(geo.segments);
    let fits = found.len() >= MIN_DIVIDERS
        && worst <= tolerance
        && (fit.1 / frame.pitch - 1.0).abs() <= 0.015
        && (fit.0 - frame.zero).abs() <= 0.01 * bar;
    let seen = found.iter().map(|&(i, _)| i as u32).collect();
    fits.then_some((
        Frame {
            scale: frame.scale,
            zero: fit.0,
            pitch: fit.1,
        },
        seen,
    ))
}

fn line_fit(points: &[(f64, f64)]) -> Option<(f64, f64)> {
    if points.len() < 2 {
        return None;
    }
    let n = points.len() as f64;
    let (sx, sy) = points
        .iter()
        .fold((0.0, 0.0), |(sx, sy), &(x, y)| (sx + x, sy + y));
    let (mx, my) = (sx / n, sy / n);
    let (sxy, sxx) = points.iter().fold((0.0, 0.0), |(sxy, sxx), &(x, y)| {
        (sxy + (x - mx) * (y - my), sxx + (x - mx) * (x - mx))
    });
    if sxx <= 0.0 {
        return None;
    }
    let slope = sxy / sxx;
    Some((my - slope * mx, slope))
}

#[derive(Clone, Copy)]
struct Column {
    x: i32,
    rgb: [f64; 3],
}

fn strict_gold([r, g, b]: [f64; 3]) -> bool {
    warm([r, g, b])
        && g >= STRICT_GOLD_GREEN_OVER_BLUE * b
        && (GOLD_GREEN_MIN * r..=GOLD_GREEN_MAX * r).contains(&g)
}

fn neutral([r, g, b]: [f64; 3]) -> bool {
    let high = r.max(g).max(b);
    high - r.min(g).min(b) <= NEUTRAL_SPREAD * high.max(1.0)
}

fn warm([r, _, b]: [f64; 3]) -> bool {
    r > 0.0 && (r - b) >= GOLD_WARMTH * r
}

fn goldish(rgb: [f64; 3]) -> bool {
    warm(rgb) && rgb[1] >= TINTED_GOLD_GREEN_OVER_BLUE * rgb[2]
}

fn within(value: f64, reference: f64, range: (f64, f64)) -> bool {
    (range.0 * reference..=range.1 * reference).contains(&value)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Gold,
    Empty,
    Other,
}

struct Levels {
    gold_green: Option<f64>,
    empty_red: Option<f64>,
    split_green: Option<f64>,
}

fn median_of(columns: &[Column], channel: usize, test: impl Fn(&Column) -> bool) -> Option<f64> {
    let mut values: Vec<f64> = columns
        .iter()
        .filter(|c| test(c))
        .map(|c| c.rgb[channel])
        .collect();
    if values.len() < MIN_REFERENCE_COLUMNS {
        None
    } else {
        median(&mut values)
    }
}

impl Levels {
    fn of(columns: &[Column]) -> Self {
        let empty_red = median_of(columns, 0, |c| neutral(c.rgb));
        let bright = |c: &Column| empty_red.is_none_or(|empty| c.rgb[0] >= GOLD_OVER_EMPTY * empty);
        let gold_green = median_of(columns, 1, |c| strict_gold(c.rgb) && bright(c));
        let empty_green = median_of(columns, 1, |c| {
            neutral(c.rgb) && gold_green.is_none_or(|gold| c.rgb[1] < EMPTY_UNDER_GOLD_GREEN * gold)
        });
        let empty_red = empty_red.or_else(|| {
            let gold = gold_green?;
            median_of(columns, 0, |c| {
                neutral(c.rgb) && c.rgb[1] < EMPTY_UNDER_GOLD_GREEN * gold
            })
        });
        let split_green = gold_green.map(|gold| match empty_green {
            Some(empty) if empty > 0.0 && empty < gold => (gold * empty).sqrt(),
            _ => EMPTY_UNDER_GOLD_GREEN * gold,
        });
        Self {
            gold_green,
            empty_red,
            split_green,
        }
    }

    fn kind(&self, rgb: [f64; 3]) -> Kind {
        let [red, green, blue] = rgb;
        let gold = match self.gold_green.zip(self.split_green) {
            Some((gold, split)) => {
                goldish(rgb) && green >= split && green <= GOLD_GREEN_MAX_OVER_REFERENCE * gold
            }
            None => {
                strict_gold(rgb)
                    && self
                        .empty_red
                        .is_some_and(|empty| red >= GOLD_OVER_EMPTY * empty)
            }
        };
        if gold {
            return Kind::Gold;
        }
        let Some(empty) = self.empty_red else {
            return Kind::Other;
        };
        let dim = self.split_green.is_none_or(|split| green < split);
        let grey = neutral(rgb) && within(red, empty, EMPTY_RED_RANGE);
        let tinted_range = if self.split_green.is_some() {
            TINTED_EMPTY_RED_RANGE
        } else {
            TINTED_EMPTY_RED_RANGE_UNREFERENCED
        };
        let tinted = warm(rgb)
            && (green - blue) <= EMPTY_GREEN_LEAN * red
            && within(red, empty, tinted_range);
        if dim && (grey || tinted) {
            Kind::Empty
        } else {
            Kind::Other
        }
    }
}

fn share_of(kinds: &[Kind], wanted: Kind) -> f64 {
    if kinds.is_empty() {
        return 1.0;
    }
    kinds.iter().filter(|&&kind| kind == wanted).count() as f64 / kinds.len() as f64
}

fn best_split(kinds: &[Kind]) -> usize {
    let mut misses_left = 0;
    let mut misses_right = kinds.iter().filter(|&&k| k == Kind::Gold).count();
    let mut best = (usize::MAX, Vec::new());
    for j in 0..=kinds.len() {
        if j > 0 {
            if kinds[j - 1] == Kind::Gold {
                misses_right -= 1;
            } else {
                misses_left += 1;
            }
        }
        let cost = misses_left + misses_right;
        if cost < best.0 {
            best = (cost, vec![j]);
        } else if cost == best.0 {
            best.1.push(j);
        }
    }
    best.1[best.1.len() / 2]
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum RowRead {
    End(f64),
    Full,
    Empty,
    Unsure,
}

fn read_row(columns: &[Column]) -> RowRead {
    if columns.len() < 16 {
        return RowRead::Unsure;
    }
    let levels = Levels::of(columns);
    let kinds: Vec<Kind> = columns.iter().map(|c| levels.kind(c.rgb)).collect();
    let split = best_split(&kinds);
    let near = BOUNDARY_COLUMNS.min(kinds.len());
    let before = &kinds[split.saturating_sub(near)..split];
    let after = &kinds[split..(split + near).min(kinds.len())];
    let agrees = share_of(&kinds[..split], Kind::Gold) >= MIN_AGREEMENT
        && share_of(&kinds[split..], Kind::Empty) >= MIN_AGREEMENT
        && share_of(before, Kind::Gold) >= BOUNDARY_AGREEMENT
        && share_of(after, Kind::Empty) >= BOUNDARY_AGREEMENT;
    if !agrees {
        return RowRead::Unsure;
    }
    match (split.checked_sub(1).map(|i| columns[i]), columns.get(split)) {
        (Some(last), Some(first)) => {
            RowRead::End(f64::midpoint(f64::from(last.x + 1), f64::from(first.x)))
        }
        (Some(_), None) if share_of(before, Kind::Gold) >= 1.0 => RowRead::Full,
        (None, Some(_))
            if columns[..near]
                .iter()
                .zip(&kinds)
                .all(|(c, kind)| *kind == Kind::Empty || !goldish(c.rgb)) =>
        {
            RowRead::Empty
        }
        _ => RowRead::Unsure,
    }
}

pub fn read(strip: &Strip<'_>, client_w: i32, client_h: i32) -> Outcome {
    let Some(geo) = geometry() else {
        return Outcome::Unsure;
    };
    if strip.is_black() {
        return Outcome::Black;
    }
    let predicted = Frame::predicted(geo, client_w, client_h);
    let mut refusal = Outcome::NotFound;
    for rows in divider_row_choices(geo, client_h, predicted.scale) {
        let Some((frame, seen)) = find_dividers(strip, &predicted, geo, &rows) else {
            continue;
        };
        match read_fill(strip, geo, &frame, &seen, client_h) {
            Outcome::Unsure => refusal = Outcome::Unsure,
            outcome => return outcome,
        }
    }
    refusal
}

fn looks_like_lead_gold(rgb: [f64; 3], start_green: f64) -> bool {
    let gold = warm(rgb)
        && rgb[1] >= LEAD_GREEN_OVER_BLUE * rgb[2]
        && rgb[1] >= LEAD_GREEN_OVER_START * start_green;
    let low = rgb.iter().copied().fold(f64::MAX, f64::min);
    let high = rgb.iter().copied().fold(0.0, f64::max);
    let end_cap = low >= LEAD_CAP_OVER_START * start_green && low >= LEAD_CAP_PALE * high;
    gold || end_cap
}

fn start_looks_uncovered(columns: &[Column], frame: &Frame) -> bool {
    let empty_red = |segment: f64| {
        median_of(columns, 0, |c| {
            let position = (f64::from(c.x) + 0.5 - frame.zero) / frame.pitch;
            neutral(c.rgb) && (segment..segment + 1.0).contains(&position)
        })
    };
    empty_red(0.0)
        .zip(empty_red(1.0))
        .is_none_or(|(first, second)| within(first, second, START_LEVEL_RANGE))
}

fn read_fill(
    strip: &Strip<'_>,
    geo: &Geometry,
    frame: &Frame,
    seen: &[u32],
    client_h: i32,
) -> Outcome {
    let full = frame.pitch * f64::from(geo.segments);
    let inset = geo.fill_inset * frame.scale;
    let skip = geo.divider_half_width * frame.scale + 0.5;
    let first = (frame.zero + inset).ceil() as i32;
    let last = (frame.zero + full - inset).floor() as i32;
    let xs: Vec<i32> = (first..last)
        .filter(|&x| {
            let centre = f64::from(x) + 0.5;
            (1..geo.segments)
                .all(|i| (centre - (frame.zero + f64::from(i) * frame.pitch)).abs() > skip)
        })
        .collect();
    let lead_from = frame.zero + LEAD_SKIP * frame.scale.max(1.0);
    let lead: Vec<i32> = (((lead_from - 0.5).ceil() as i32)..first).collect();
    let rows = rows_between(client_h, frame.scale, geo.fill_rows);
    let shown = |i: u32| i == 0 || i >= geo.segments || seen.contains(&i);
    let mut start_shown = shown(1) && shown(2);
    let mut lead_filled = false;
    let mut reads = Vec::with_capacity(rows.len());
    for &y in &rows {
        let columns: Option<Vec<Column>> = xs
            .iter()
            .map(|&x| strip.rgb(x, y).map(|rgb| Column { x, rgb }))
            .collect();
        let Some(columns) = columns else {
            return Outcome::Unsure;
        };
        start_shown &= start_looks_uncovered(&columns, frame);
        let mut start: Vec<f64> = columns
            .iter()
            .take(START_COLUMNS)
            .map(|c| c.rgb[1])
            .collect();
        if let Some(start_green) = median(&mut start) {
            lead_filled |= lead
                .iter()
                .filter_map(|&x| strip.rgb(x, y))
                .any(|rgb| looks_like_lead_gold(rgb, start_green));
        }
        reads.push(read_row(&columns));
    }
    let whole_comb = seen.len() + MAX_HIDDEN_DIVIDERS >= geo.segments as usize - 1;
    match reads.first().copied() {
        Some(RowRead::Full) if whole_comb && reads.iter().all(|r| *r == RowRead::Full) => {
            Outcome::Full
        }
        Some(RowRead::Empty)
            if whole_comb
                && start_shown
                && !lead_filled
                && reads.iter().all(|r| *r == RowRead::Empty) =>
        {
            Outcome::Percent(0.0)
        }
        Some(RowRead::End(_)) => {
            let mut ends: Vec<f64> = reads
                .iter()
                .filter_map(|r| match r {
                    RowRead::End(end) => Some(*end),
                    _ => None,
                })
                .collect();
            if ends.len() != reads.len() {
                return Outcome::Unsure;
            }
            let spread = ends.iter().copied().fold(f64::MIN, f64::max)
                - ends.iter().copied().fold(f64::MAX, f64::min);
            let Some(end) = median(&mut ends) else {
                return Outcome::Unsure;
            };
            let position = ((end - frame.zero) / frame.pitch).max(0.0);
            let nearest = position.round();
            let around = if (position - nearest).abs() * frame.pitch <= skip + 1.0 {
                (nearest as u32).saturating_sub(1)..=nearest as u32 + 1
            } else {
                position.floor() as u32..=position.floor() as u32 + 1
            };
            if spread > 2.0 * frame.scale + 1.0 || !around.into_iter().all(shown) {
                return Outcome::Unsure;
            }
            Outcome::Percent(((end - frame.zero) / full * 100.0).clamp(0.0, 99.9))
        }
        _ => Outcome::Unsure,
    }
}
