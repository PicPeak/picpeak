/**
 * The live preview's GPU pipeline (issue 2619): one full-screen pass that
 * maps every output pixel back onto the base image (an affine matrix from
 * editMath.inverseAffine) and runs editMath.scenePixel and outputPixel there,
 * the server's formulas. What depends only on the sliders (the white balance
 * matrix, levels, the shoulder) is worked out once in JS (editMath.prepare)
 * and handed over as uniforms. The detail texture (log luminance and its two
 * blurs) is built once per photo on the CPU with the server's blur, so a
 * slider move costs exactly one draw.
 *
 * GLSL ES 1.00, which WebGL2 runs as well. The textures of a RAW are
 * half-float linear (WebGL2 only); WebGL1 shows the 8-bit base without the
 * detail texture.
 *
 * A filter's 3D LUT comes as a 2D texture: its blue slices laid out as tiles
 * (lutLayout), each slice sampled bilinearly in red and green by the GPU and
 * the two nearest slices mixed here. That is the trilinear sample the server
 * takes, and it needs no sampler3D, which GLSL ES 1.00 lacks: the filter
 * shows on WebGL2 and WebGL1 alike (and on the canvas fallback through
 * editMath.applyLut).
 *
 * Masks (round 5): each mask's weight is rastered on the CPU with the
 * server's weight function (editLocal.maskWeight) into a channel of two
 * RGBA textures (up to eight masks), sampled at the pixel's source point;
 * their local sliders come as uniforms, and the shader adds them to the
 * global ones as editMath.scenePixel does. 8-bit weights work on WebGL1 too.
 * The retouch (spots, red eyes) is not here: it is done on the base pixels
 * before they are uploaded, so the image texture is already healed.
 *
 * Every number of the pipeline is written into the source from
 * editMath.TUNING (which the fixtures pin to the server's), so the shader
 * has no constants of its own. "Before" is the same pass with the tone at
 * its defaults. scripts/photo-editor-shader-check.mjs compiles it in a real
 * browser and compares its pixels with editMath.referencePixel.
 */
import { G0, LOCAL_WB, LUMA, MIN_LEVEL, TUNING as T } from './editMath';

/** A number as a GLSL float literal. */
const f = (value: number) => (Number.isInteger(value) ? value.toFixed(1) : String(value));

/** What a clipped highlight and a clipped shadow are painted with when the clipping is shown (sRGB). */
export const CLIP_HIGHLIGHT = [1, 0.1, 0.1] as const;
export const CLIP_SHADOW = [0.1, 0.3, 1] as const;
/** The mask overlay (O): this red, at this share where the weight is 1. */
export const MASK_OVERLAY = [1, 0.15, 0.15] as const;
export const MASK_OVERLAY_SHARE = 0.55;
/** Masks the shader takes: four a texture, two textures. */
export const MAX_SHADER_MASKS = 8;

/** The uniforms the fragment shader declares; the renderer looks up exactly these. */
export const UNIFORMS = [
  'u_image', 'u_detail', 'u_srcSize', 'u_outSize', 'u_mapX', 'u_mapY', 'u_linear', 'u_baseline', 'u_hasDetail',
  'u_matrix', 'u_local', 'u_tone', 'u_ends', 'u_white', 'u_shoulder', 'u_sigmoid', 'u_clip', 'u_background',
  'u_lut', 'u_lutShape', 'u_lutAmount',
  'u_mask0', 'u_mask1', 'u_maskAdj', 'u_masks', 'u_overlay', 'u_contrast',
] as const;

/** Where a LUT's blue slices go in its 2D texture: tiles of size x size, `columns` a row. */
export function lutLayout(size: number) {
  const columns = Math.ceil(Math.sqrt(size));
  const rows = Math.ceil(size / columns);
  return { columns, rows, width: columns * size, height: rows * size };
}

export const VERTEX_SHADER = `
attribute vec2 a_position;
void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
}
`;

export const FRAGMENT_SHADER = `
precision highp float;

uniform sampler2D u_image;
uniform sampler2D u_detail;
uniform vec2 u_srcSize;
// The size of what is drawn on (the canvas, or an offscreen target).
uniform vec2 u_outSize;
// Its pixel (from the top left) -> source pixel: x = dot(u_mapX, (px, py, 1)), y likewise.
// The renderer folds the pane's place and zoom into this map.
uniform vec3 u_mapX;
uniform vec3 u_mapY;
uniform float u_linear;
uniform float u_baseline;
uniform float u_hasDetail;
uniform mat3 u_matrix;
// clarity, sharpen, shadows, highlights (slider / 100)
uniform vec4 u_local;
// gamma, whites, blacks, saturation
uniform vec4 u_tone;
// vibrance, bw, white level, black level
uniform vec4 u_ends;
// white's tonal zone, the lift of black, 1 / white's luminance
uniform vec3 u_white;
// where the shoulder ends: for neutrals, for the strongest colour
uniform vec2 u_shoulder;
// sigmoid n, phi, e
uniform vec3 u_sigmoid;
// Clipping shown on the preview only: highlights, shadows (1 or 0)
uniform vec2 u_clip;
uniform vec3 u_background;
// The filter: its LUT (lutLayout), points per axis, tiles a row and rows; the strength (0: none).
uniform sampler2D u_lut;
uniform vec3 u_lutShape;
uniform float u_lutAmount;
// Masks: their weights (four a texture), their sliders times their amounts, three vec4 each:
// (exposure, contrast, highlights, shadows), (whites, blacks, temperature, tint), (saturation, clarity, -, -), slider units.
uniform sampler2D u_mask0;
uniform sampler2D u_mask1;
uniform vec4 u_maskAdj[24];
// 1 when any mask changes pixels; the mask shown red (0..7), or -1.
uniform float u_masks;
uniform float u_overlay;
// The global contrast slider / 100 (a mask's is added to it).
uniform float u_contrast;

const vec3 LUMA = vec3(${f(LUMA[0])}, ${f(LUMA[1])}, ${f(LUMA[2])});
const float G0 = ${f(G0)};
const float LOG_G0 = ${f(Math.log2(G0))};
const vec3 WB_T = vec3(${LOCAL_WB.temperature.map(f).join(', ')});
const vec3 WB_N = vec3(${LOCAL_WB.tint.map(f).join(', ')});

float toLinear(float c) {
  return c <= ${f(T.srgb.cut)} ? c / ${f(T.srgb.slope)} : pow((c + ${f(T.srgb.offset)}) / ${f(1 + T.srgb.offset)}, ${f(T.srgb.gamma)});
}
float toSrgb(float l) {
  return l <= ${f(T.srgb.linearCut)} ? ${f(T.srgb.slope)} * l : ${f(1 + T.srgb.offset)} * pow(l, 1.0 / ${f(T.srgb.gamma)}) - ${f(T.srgb.offset)};
}
float level(float y) {
  return log2(max(y, ${f(MIN_LEVEL)}));
}
float limiter(float d, float s) {
  return d / (1.0 + (d / s) * (d / s));
}
float coring(float d, float t) {
  return (d * d) / (d * d + t * t);
}
float sigmoidCurve(float x) {
  float p = pow(max(x, 0.0) + u_sigmoid.y, u_sigmoid.x);
  return p / (p + u_sigmoid.z);
}
vec3 lutTile(float slice, vec2 inTile) {
  float n = u_lutShape.x;
  // Whole slice numbers: the half keeps floor() off a value just under one.
  vec2 tile = vec2(mod(slice, u_lutShape.y), floor((slice + 0.5) / u_lutShape.y));
  return texture2D(u_lut, (tile * n + inTile) / vec2(u_lutShape.y * n, u_lutShape.z * n)).rgb;
}
vec3 lookUp(vec3 c) {
  float last = u_lutShape.x - 1.0;
  vec3 s = clamp(c, 0.0, 1.0) * last;
  float slice = min(floor(s.b), last - 1.0);
  // Texel centres of the slice: red and green between them are the GPU's bilinear sample.
  vec2 inTile = s.rg + 0.5;
  return mix(lutTile(slice, inTile), lutTile(slice + 1.0, inTile), s.b - slice);
}
float skinWeight(vec3 c) {
  float mx = max(c.r, max(c.g, c.b));
  float mn = min(c.r, min(c.g, c.b));
  if (mx <= mn) return 0.0;
  float d = mx - mn;
  float hue;
  if (mx == c.r) hue = mod((c.g - c.b) / d, 6.0);
  else if (mx == c.g) hue = (c.b - c.r) / d + 2.0;
  else hue = (c.r - c.g) / d + 4.0;
  hue *= 60.0;
  if (hue < 0.0) hue += 360.0;
  float away = min(abs(hue - ${f(T.skinHue)}), 360.0 - abs(hue - ${f(T.skinHue)}));
  return exp(-(away / ${f(T.skinWidth)}) * (away / ${f(T.skinWidth)}));
}

void main() {
  vec3 outPx = vec3(gl_FragCoord.x, u_outSize.y - gl_FragCoord.y, 1.0);
  vec2 src = vec2(dot(u_mapX, outPx), dot(u_mapY, outPx));
  if (src.x < -0.5 || src.y < -0.5 || src.x > u_srcSize.x + 0.5 || src.y > u_srcSize.y + 0.5) {
    gl_FragColor = vec4(u_background, 1.0);
    return;
  }
  vec2 uv = src / u_srcSize;
  vec3 c = texture2D(u_image, uv).rgb;
  vec3 rgb = u_linear > 0.5 ? c * u_baseline : vec3(toLinear(c.r), toLinear(c.g), toLinear(c.b));
  float dc = 0.0;
  float ds = 0.0;
  if (u_hasDetail > 0.5) {
    vec3 d = texture2D(u_detail, uv).rgb;
    dc = d.r - d.g;
    ds = d.r - d.b;
  }

  rgb = u_matrix * rgb;
  // The global sliders, and the masks' added to them where they reach.
  float clarity = u_local.x;
  float highlights = u_local.w;
  float shadows = u_local.z;
  float gamma = u_tone.x;
  float whites = u_tone.y;
  float blacks = u_tone.z;
  float saturation = u_tone.w;
  float lift = u_white.y;
  float boost = 1.0;
  vec4 w0 = texture2D(u_mask0, uv);
  vec4 w1 = texture2D(u_mask1, uv);
  if (u_masks > 0.5) {
    float weights[8];
    weights[0] = w0.r; weights[1] = w0.g; weights[2] = w0.b; weights[3] = w0.a;
    weights[4] = w1.r; weights[5] = w1.g; weights[6] = w1.b; weights[7] = w1.a;
    vec4 a = vec4(0.0);
    vec4 b = vec4(0.0);
    vec2 c = vec2(0.0);
    for (int i = 0; i < 8; i++) {
      a += weights[i] * u_maskAdj[i * 3];
      b += weights[i] * u_maskAdj[i * 3 + 1];
      c += weights[i] * u_maskAdj[i * 3 + 2].xy;
    }
    float t = b.z / 100.0;
    float n = b.w / 100.0;
    rgb *= exp2(vec3(a.x) + t * WB_T + n * WB_N);
    if (a.y != 0.0) gamma = exp2(${f(T.contrastGain)} * clamp(u_contrast + a.y / 100.0, -1.0, 1.0));
    highlights = clamp(highlights + a.z / 100.0, -1.0, 1.0);
    shadows = clamp(shadows + a.w / 100.0, -1.0, 1.0);
    whites = clamp(whites + b.x / 100.0, -1.0, 1.0);
    blacks = clamp(blacks + b.y / 100.0, -1.0, 1.0);
    saturation = clamp(saturation + c.x / 100.0, -1.0, 1.0);
    clarity = clamp(clarity + c.y / 100.0, -1.0, 1.0);
    lift = blacks > 0.0 ? min(${f(T.blacksLift)} * blacks, 0.5 / u_white.z) : 0.0;
    if (a.x > 0.0) boost = exp2(a.x);
  }
  float y = dot(rgb, LUMA);
  float lv = level(y);
  float local = limiter(dc, ${f(T.localLimit)});
  float detail = 0.0;
  if (clarity != 0.0 || u_local.y != 0.0) {
    float gate = smoothstep(${f(T.detailShadowGate[0])}, ${f(T.detailShadowGate[1])}, lv)
      * (u_linear > 0.5 ? 1.0 : 1.0 - smoothstep(${f(T.detailWhiteGate[0])}, ${f(T.detailWhiteGate[1])}, y));
    if (clarity > 0.0) detail += ${f(T.clarityGain)} * clarity * local * coring(dc, ${f(T.clarityCore)}) * gate;
    else if (clarity < 0.0) detail += ${f(T.claritySoften)} * clarity * dc;
    if (u_local.y != 0.0) detail += ${f(T.sharpenGain)} * u_local.y * limiter(ds, ${f(T.sharpenLimit)}) * coring(ds, ${f(T.sharpenCore)}) * gate;
    detail /= 1.0 + abs(detail);
  }
  float zone = lv - ${f(T.zoneLocal)} * local - LOG_G0;
  float shift = detail;
  float bright = smoothstep(${f(T.highlightZone[0])}, ${f(T.highlightZone[1])}, zone);
  // To the left on a JPEG the pull ends at white.
  if (highlights < 0.0 && u_linear < 0.5) bright *= 1.0 - smoothstep(u_white.x - ${f(T.highlightTaper)}, u_white.x, zone);
  shift += ${f(T.zoneGain)} * highlights * bright;
  if (shadows != 0.0) {
    shift += ${f(T.zoneGain)} * shadows * (1.0 - smoothstep(${f(T.shadowZone[0])}, ${f(T.shadowZone[1])}, zone))
      * (shadows > 0.0 ? smoothstep(${f(T.shadowFloor[0])}, ${f(T.shadowFloor[1])}, zone) : 1.0);
  }
  rgb *= exp2(shift);

  if (gamma != 1.0) {
    y = dot(rgb, LUMA);
    if (y > 0.0) rgb *= G0 * pow(y / G0, gamma) / y;
  }

  if (whites != 0.0 || blacks != 0.0) {
    float end = level(dot(rgb, LUMA)) - ${f(T.zoneLocal)} * local;
    float ends = whites * smoothstep(u_ends.z - ${f(T.whitesWindow)}, u_ends.z, end);
    if (blacks < 0.0) ends += ${f(T.blacksGain)} * blacks * (1.0 - smoothstep(u_ends.w, u_ends.w + ${f(T.blacksWindow)}, end));
    rgb *= exp2(ends);
    if (lift > 0.0) rgb += vec3(lift * max(0.0, 1.0 - dot(rgb, LUMA) * u_white.z));
  }

  y = dot(rgb, LUMA);
  float mx = max(rgb.r, max(rgb.g, rgb.b));
  float mn = min(rgb.r, min(rgb.g, rgb.b));
  float k = 1.0 + saturation;
  float chroma = (mx - mn) / max(mx, 1e-6);
  if (u_ends.x > 0.0) k *= 1.0 + u_ends.x * (1.0 - chroma) * (1.0 - chroma) * (1.0 - ${f(T.vibranceSkin)} * skinWeight(rgb));
  else if (u_ends.x < 0.0) k *= 1.0 + u_ends.x * smoothstep(${f(T.vibranceFade[0])}, ${f(T.vibranceFade[1])}, chroma);
  if (mn < 0.0 && y > 0.0) k = min(k, y / (y - mn));
  rgb = vec3(y) + k * (rgb - vec3(y));
  if (u_ends.y > 0.5) rgb = vec3(dot(rgb, LUMA));

  if (u_linear > 0.5) {
    // The sigmoid per channel, the middle channel kept where the hue had it.
    float hi = max(rgb.r, max(rgb.g, rgb.b));
    float lo = min(rgb.r, min(rgb.g, rgb.b));
    float mid = rgb.r + rgb.g + rgb.b - hi - lo;
    float t = hi > lo ? (mid - lo) / (hi - lo) : 0.0;
    vec3 curved = vec3(sigmoidCurve(rgb.r), sigmoidCurve(rgb.g), sigmoidCurve(rgb.b));
    float outHi = sigmoidCurve(hi);
    float outLo = sigmoidCurve(lo);
    float outMid = outLo + t * (outHi - outLo);
    if (hi > lo) {
      // Which channel is the middle one: neither the largest nor the smallest.
      if (rgb.r != hi && rgb.r != lo) curved.r = outMid;
      else if (rgb.g != hi && rgb.g != lo) curved.g = outMid;
      else if (rgb.b != hi && rgb.b != lo) curved.b = outMid;
    }
    rgb = curved;
  } else if (u_shoulder.y * boost > 1.0) {
    float peak = max(rgb.r, max(rgb.g, rgb.b));
    float knee = ${f(T.shoulderKnee)};
    if (peak > knee) {
      // A neutral ends where white went, a colour where the strongest colour went.
      float low = max(0.0, min(rgb.r, min(rgb.g, rgb.b)));
      float end = mix(u_shoulder.x, u_shoulder.y, min(1.0, (peak - low) / peak)) * boost;
      if (end > 1.0) {
        float u = (peak - knee) / (1.0 - knee);
        float top = (end - knee) / (1.0 - knee);
        float mapped = knee + (1.0 - knee) * (u * (1.0 + u / (top * top))) / (1.0 + u);
        rgb *= mapped / peak;
      }
    }
  }
  float most = max(rgb.r, max(rgb.g, rgb.b));
  if (u_clip.x > 0.5 && most >= 1.0) {
    gl_FragColor = vec4(${CLIP_HIGHLIGHT.map(f).join(', ')}, 1.0);
    return;
  }
  if (u_clip.y > 0.5 && most <= 0.0) {
    gl_FragColor = vec4(${CLIP_SHADOW.map(f).join(', ')}, 1.0);
    return;
  }
  rgb = clamp(rgb, 0.0, 1.0);
  vec3 encoded = vec3(toSrgb(rgb.r), toSrgb(rgb.g), toSrgb(rgb.b));
  if (u_lutAmount > 0.0) encoded = mix(encoded, lookUp(encoded), u_lutAmount);
  if (u_overlay > -0.5) {
    // The mask chosen, red over the picture (preview only).
    float shown = u_overlay < 0.5 ? w0.r : u_overlay < 1.5 ? w0.g : u_overlay < 2.5 ? w0.b : u_overlay < 3.5 ? w0.a
      : u_overlay < 4.5 ? w1.r : u_overlay < 5.5 ? w1.g : u_overlay < 6.5 ? w1.b : w1.a;
    encoded = mix(encoded, vec3(${MASK_OVERLAY.map(f).join(', ')}), ${f(MASK_OVERLAY_SHARE)} * shown);
  }
  gl_FragColor = vec4(encoded, 1.0);
}
`;
