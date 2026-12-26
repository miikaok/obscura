//! Synthetic media in the spirit of the name: small black-and-white scenes lit
//! by a single source, as if photographed through a pinhole.
//!
//! `fixtures photo <scene> <width> <height>` writes a binary PGM to stdout.
//! `fixtures film <width> <height> <fps> <seconds>` writes raw gray8 frames.
//! Every film frame carries its number as a strip of 16 blocks (plus a white
//! and a black reference block), so a test can tell which frame it is seeing.

use std::f32::consts::TAU;
use std::io::{self, Write};
use std::ops::{Add, Mul, Sub};
use std::thread;

#[derive(Clone, Copy)]
struct V(f32, f32, f32);
impl Add for V {
    type Output = Self;
    fn add(self, o: Self) -> Self {
        Self(self.0 + o.0, self.1 + o.1, self.2 + o.2)
    }
}
impl Sub for V {
    type Output = Self;
    fn sub(self, o: Self) -> Self {
        Self(self.0 - o.0, self.1 - o.1, self.2 - o.2)
    }
}
impl Mul<f32> for V {
    type Output = Self;
    fn mul(self, k: f32) -> Self {
        Self(self.0 * k, self.1 * k, self.2 * k)
    }
}
impl V {
    fn dot(self, o: Self) -> f32 {
        self.0 * o.0 + self.1 * o.1 + self.2 * o.2
    }
    fn len(self) -> f32 {
        self.dot(self).sqrt()
    }
    fn unit(self) -> Self {
        self * (1.0 / self.len().max(1e-6))
    }
    fn cross(self, o: Self) -> Self {
        Self(self.1 * o.2 - self.2 * o.1, self.2 * o.0 - self.0 * o.2, self.0 * o.1 - self.1 * o.0)
    }
}

fn box_sdf(p: V, half: V) -> f32 {
    let q = V(p.0.abs() - half.0, p.1.abs() - half.1, p.2.abs() - half.2);
    let outside = V(q.0.max(0.0), q.1.max(0.0), q.2.max(0.0)).len();
    outside + q.0.max(q.1).max(q.2).min(0.0)
}

fn hash(x: i32, y: i32) -> f32 {
    let mut h = (x as u32).wrapping_mul(0x9E37_79B1) ^ (y as u32).wrapping_mul(0x85EB_CA77);
    h = (h ^ (h >> 15)).wrapping_mul(0x2C1B_3C6D);
    h = (h ^ (h >> 12)).wrapping_mul(0x297A_2D39);
    ((h ^ (h >> 15)) & 0xFFFF) as f32 / 65535.0
}

fn noise(x: f32, y: f32) -> f32 {
    let (ix, iy) = (x.floor(), y.floor());
    let (fx, fy) = (x - ix, y - iy);
    let (ux, uy) = (fx * fx * (3.0 - 2.0 * fx), fy * fy * (3.0 - 2.0 * fy));
    let (ix, iy) = (ix as i32, iy as i32);
    let top = hash(ix, iy) * (1.0 - ux) + hash(ix + 1, iy) * ux;
    let bottom = hash(ix, iy + 1) * (1.0 - ux) + hash(ix + 1, iy + 1) * ux;
    top * (1.0 - uy) + bottom * uy
}

fn fbm(mut x: f32, mut y: f32) -> f32 {
    let (mut sum, mut gain) = (0.0, 0.5);
    for _ in 0..5 {
        sum += noise(x, y) * gain;
        (x, y) = (x * 2.03 + 17.0, y * 2.03 + 9.0);
        gain *= 0.5;
    }
    sum
}

struct Scene {
    sdf: fn(V) -> f32,
    eye: V,
    target: V,
    fov: f32,
    light: V,
    ambient: f32,
    /// Brightness of light scattered by dust, for visible beams.
    haze: f32,
    sky: f32,
    far: f32,
}

/// A bare room. Light enters through one opening in the left wall.
fn room(p: V) -> f32 {
    let centre = p - V(0.0, 1.6, 0.0);
    let shell = box_sdf(centre, V(3.5, 2.1, 4.5)).max(-box_sdf(centre, V(3.0, 1.6, 4.0)));
    let slot = box_sdf(p - V(-3.3, 2.45, -0.7), V(0.7, 0.4, 0.4));
    let sphere = (p - V(0.55, 0.62, -1.5)).len() - 0.62;
    let plinth = box_sdf(p - V(-0.95, 0.3, -2.2), V(0.32, 0.3, 0.32));
    let wall = shell.max(-slot);
    wall.min(sphere).min(plinth)
}

fn stairs(p: V) -> f32 {
    let step = 0.42;
    let mut d = p.1 + 6.0;
    let base = (p.0 / step).round();
    for n in -3..=3 {
        let i = (base + n as f32).clamp(-14.0, 18.0);
        let h = i * 0.27;
        d = d.min(box_sdf(p - V(i * step, h - 5.0, 0.0), V(step * 0.5, 5.0, 2.1)));
    }
    let wall = 2.35 - p.2;
    d.min(wall)
}

fn dunes(p: V) -> f32 {
    let ridge = (p.0 * 0.2 + p.2 * 0.16 + noise(p.0 * 0.11, p.2 * 0.11) * 3.4).sin();
    let height = (1.0 - ridge.abs()).powf(1.35) * 2.1 + noise(p.0 * 0.07, p.2 * 0.07) * 1.8;
    let ripple = (p.0 * 5.0 + p.2 * 2.2 + noise(p.0 * 0.7, p.2 * 0.7) * 4.0).sin() * 0.016;
    (p.1 - height - ripple) * 0.45
}

fn arches(p: V) -> f32 {
    let spacing = 2.4;
    let z = p.2 - spacing * (p.2 / spacing).round().clamp(-1.0, 9.0);
    let slab = box_sdf(V(p.0, p.1 - 2.4, z), V(3.4, 2.4, 0.34));
    let radius = 1.25;
    let arch = if p.1 > 2.2 { V(p.0, p.1 - 2.2, 0.0).len() - radius } else { p.0.abs() - radius };
    slab.max(-arch).min(p.1).min(3.4 - p.0)
}

fn stones(p: V) -> f32 {
    let list = [
        (V(0.0, 0.42, 0.0), V(1.25, 0.42, 0.95)),
        (V(0.1, 1.13, 0.05), V(0.92, 0.32, 0.75)),
        (V(-0.06, 1.68, 0.0), V(0.62, 0.25, 0.5)),
        (V(0.05, 2.09, 0.02), V(0.36, 0.19, 0.32)),
        (V(2.3, 0.3, 0.9), V(0.55, 0.3, 0.42)),
    ];
    let mut d = p.1;
    for (centre, radii) in list {
        let q = p - centre;
        let k0 = V(q.0 / radii.0, q.1 / radii.1, q.2 / radii.2).len();
        let k1 = V(q.0 / (radii.0 * radii.0), q.1 / (radii.1 * radii.1), q.2 / (radii.2 * radii.2))
            .len();
        d = d.min(k0 * (k0 - 1.0) / k1.max(1e-4));
    }
    d
}

fn scene(name: &str, time: f32) -> Scene {
    let swing = (time * TAU).sin();
    match name {
        "room" => Scene {
            sdf: room,
            eye: V(0.35, 1.35, 3.5),
            target: V(0.0, 1.12, -1.2),
            fov: 1.02,
            light: V(-1.0, 0.5 + swing * 0.09, 0.22 + swing * 0.12),
            ambient: 0.13,
            haze: 0.3,
            sky: 1.4,
            far: 14.0,
        },
        // The same room, framed for a phone with space for text below.
        "welcome" => Scene {
            sdf: room,
            eye: V(-0.5, 1.0, 2.7),
            target: V(0.62, 0.72, -1.2),
            fov: 1.45,
            light: V(-1.0, 0.5, 0.22),
            ambient: 0.13,
            haze: 0.42,
            sky: 1.4,
            far: 14.0,
        },
        "stairs" => Scene {
            sdf: stairs,
            eye: V(-3.6, 1.6, -5.2),
            target: V(1.1, 0.75, 0.6),
            fov: 0.72,
            light: V(-0.35, 0.85, -0.75),
            ambient: 0.06,
            haze: 0.0,
            sky: 0.015,
            far: 40.0,
        },
        "dunes" => Scene {
            sdf: dunes,
            eye: V(0.0, 6.4, -12.0),
            target: V(1.5, 1.6, 4.0),
            fov: 0.72,
            light: V(-0.9, 0.24, 0.35),
            ambient: 0.05,
            haze: 0.0,
            sky: 0.32,
            far: 70.0,
        },
        "arches" => Scene {
            sdf: arches,
            eye: V(-0.35, 1.5, -5.2),
            target: V(0.1, 1.75, 6.0),
            fov: 0.95,
            light: V(-0.8, 0.62, -0.34),
            ambient: 0.05,
            haze: 0.0,
            sky: 0.03,
            far: 60.0,
        },
        "stones" => Scene {
            sdf: stones,
            eye: V(-0.4, 1.7, -6.4),
            target: V(0.25, 0.95, 0.0),
            fov: 0.62,
            light: V(0.85, 0.5, -0.2),
            ambient: 0.045,
            haze: 0.0,
            sky: 0.05,
            far: 40.0,
        },
        other => panic!("unknown scene {other}"),
    }
}

fn march(s: &Scene, from: V, dir: V, far: f32) -> Option<f32> {
    let mut t = 0.02;
    for _ in 0..130 {
        let d = (s.sdf)(from + dir * t);
        if d < 0.0012 * (1.0 + t * 0.25) {
            return Some(t);
        }
        t += d;
        if t > far {
            return None;
        }
    }
    Some(t)
}

fn sunlight(s: &Scene, from: V, light: V) -> f32 {
    let (mut t, mut lit) = (0.03, 1.0f32);
    for _ in 0..70 {
        let d = (s.sdf)(from + light * t);
        if d < 0.0008 {
            return 0.0;
        }
        lit = lit.min(26.0 * d / t);
        t += d.clamp(0.01, 1.2);
        if t > 16.0 {
            break;
        }
    }
    lit.clamp(0.0, 1.0)
}

fn shade(s: &Scene, dir: V, jitter: f32) -> f32 {
    let light = s.light.unit();
    let hit = march(s, s.eye, dir, s.far);
    let mut tone = match hit {
        None => s.sky * (0.55 + 0.45 * (1.0 - dir.1.max(0.0)).powi(3)),
        Some(t) => {
            let p = s.eye + dir * t;
            let e = 0.0015 * (1.0 + t * 0.2);
            let f = s.sdf;
            let normal = V(
                f(p + V(e, 0.0, 0.0)) - f(p - V(e, 0.0, 0.0)),
                f(p + V(0.0, e, 0.0)) - f(p - V(0.0, e, 0.0)),
                f(p + V(0.0, 0.0, e)) - f(p - V(0.0, 0.0, e)),
            )
            .unit();
            let start = p + normal * (e * 3.0);
            let mut open = 1.0;
            for step in 1..=4 {
                let h = step as f32 * 0.13;
                open -= (h - f(p + normal * h)).max(0.0) * 0.9 / step as f32;
            }
            let texture = 0.86 + 0.28 * (fbm(p.0 * 3.1 + p.1, p.2 * 3.1 + p.1 * 1.7) - 0.5);
            let sun = normal.dot(light).max(0.0) * sunlight(s, start, light);
            let bounce = s.ambient * (0.65 + 0.35 * normal.1) * open.clamp(0.0, 1.0);
            let fade = (-t / (s.far * 0.9)).exp();
            (sun * 1.05 + bounce) * texture * fade
                + s.sky * 0.4 * (1.0 - fade) * f32::from(s.haze == 0.0)
        }
    };
    if s.haze > 0.0 {
        let reach = hit.unwrap_or(s.far).min(9.0);
        let steps = 30;
        let mut glow = 0.0;
        for i in 0..steps {
            let t = reach * (i as f32 + jitter) / steps as f32;
            glow += sunlight(s, s.eye + dir * t, light);
        }
        tone += glow * reach / steps as f32 * s.haze;
    }
    tone
}

/// Filmic curve, vignette and grain, to an 8-bit gray value.
fn develop(tone: f32, u: f32, v: f32, x: usize, y: usize, seed: i32) -> u8 {
    let vignette = 1.0 - 0.34 * (u * u + v * v);
    let exposed = 1.0 - (-tone * 1.9 * vignette).exp();
    let curve = exposed * exposed * (3.0 - 2.0 * exposed) * 0.45 + exposed * 0.55;
    let grain = hash(x as i32 + seed * 131, y as i32 - seed * 57) - 0.5;
    ((0.028 + curve * 0.93 + grain * 0.035).clamp(0.0, 1.0) * 255.0) as u8
}

fn sea(u: f32, v: f32) -> f32 {
    let horizon = -0.08;
    let moon = V(u - 0.24, v + 0.52, 0.0).len();
    if v < horizon {
        let cloud = fbm(u * 2.2 + 3.0, v * 7.0) * 0.22;
        let disc = if moon < 0.085 { 1.7 } else { 0.0 };
        0.05 + (-(moon * 5.0)).exp() * 0.55 + disc + cloud * (0.25 + (v + 1.0) * 0.3)
    } else {
        let depth = 0.09 / (v - horizon + 0.012);
        let wave = fbm(u * depth * 9.0 + 5.0, depth * 26.0);
        let path = (-((u - 0.24) / (0.06 + (v - horizon) * 0.33)).powi(2)).exp();
        0.028 + path * (wave - 0.42).max(0.0) * 4.2 + wave * 0.05
    }
}

fn render(
    name: &str,
    width: usize,
    height: usize,
    time: f32,
    samples: usize,
    seed: i32,
) -> Vec<u8> {
    let mut out = vec![0u8; width * height];
    let rows = height.div_ceil(thread::available_parallelism().map_or(4, |n| n.get()));
    thread::scope(|scope| {
        for (band, chunk) in out.chunks_mut(rows * width).enumerate() {
            scope.spawn(move || {
                let s = (name != "sea").then(|| scene(name, time));
                for (i, pixel) in chunk.iter_mut().enumerate() {
                    let (x, y) = (i % width, band * rows + i / width);
                    let mut tone = 0.0;
                    for sample in 0..samples {
                        let dx = (sample % 2) as f32 * 0.5 + 0.25;
                        let dy = (sample / 2) as f32 * 0.5 + 0.25;
                        let u = (2.0 * (x as f32 + dx) - width as f32) / height as f32;
                        let v = (2.0 * (y as f32 + dy) - height as f32) / height as f32;
                        tone += match &s {
                            None => sea(u, v),
                            Some(s) => {
                                let forward = (s.target - s.eye).unit();
                                let right = V(0.0, 1.0, 0.0).cross(forward).unit();
                                let up = forward.cross(right);
                                let scale = (s.fov * 0.5).tan() * 1.25;
                                let dir = (forward + right * (u * scale) - up * (v * scale)).unit();
                                shade(s, dir, hash(x as i32, y as i32 + sample as i32 * 7))
                            }
                        };
                    }
                    let u = x as f32 / width as f32 * 2.0 - 1.0;
                    let v = y as f32 / height as f32 * 2.0 - 1.0;
                    *pixel = develop(tone / samples as f32, u, v, x, y, seed);
                }
            });
        }
    });
    out
}

/// Stamps `number` into the bottom of a frame: white, black, then 16 bits.
fn stamp(frame: &mut [u8], width: usize, height: usize, number: usize) {
    let cell = width / 40;
    let left = width / 2 - cell * 9;
    let top = height - cell * 2;
    for slot in 0..18 {
        let bright = match slot {
            0 => true,
            1 => false,
            bit => number >> (17 - bit) & 1 == 1,
        };
        for y in top..top + cell {
            let start = y * width + left + slot * cell;
            frame[start..start + cell].fill(if bright { 235 } else { 16 });
        }
    }
}

fn main() -> io::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let number = |i: usize| args[i].parse::<usize>().expect("a number");
    let mut out = io::stdout().lock();
    match args.first().map(String::as_str) {
        Some("photo") => {
            let (width, height) = (number(2), number(3));
            write!(out, "P5\n{width} {height}\n255\n")?;
            out.write_all(&render(&args[1], width, height, 0.0, 4, 1))
        }
        Some("film") => {
            let (width, height, frames) = (number(1), number(2), number(3) * number(4));
            for index in 0..frames {
                // Grain is held for a few frames, which film scans never do but
                // which keeps the encoded fixture small.
                let time = index as f32 / frames as f32;
                let mut frame = render("room", width, height, time, 1, (index / 15) as i32);
                stamp(&mut frame, width, height, index);
                out.write_all(&frame)?;
            }
            Ok(())
        }
        _ => {
            eprintln!("usage: fixtures photo <scene> <w> <h> | film <w> <h> <fps> <seconds>");
            std::process::exit(2)
        }
    }
}
