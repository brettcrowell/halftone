#version 300 es
precision highp float;

uniform sampler2D uTexY;
uniform sampler2D uTexCb;
uniform sampler2D uTexCr;
uniform sampler2D uTexDiff;
uniform sampler2D uTexSource;

uniform vec2 uCanvasSize;    // Full native physical canvas size (px)
uniform vec2 uGridSize;      // Halftone grid resolution (cols, rows)
uniform int uColorMode;      // 0 = Mono, 1/2 = Color (YCbCr -> CMYK)
uniform int uMaskType;       // 0=Euclidean, 1=Round, 2=Elliptical, 3=Diamond, 4=Line, 5=Bayer8x8
uniform int uPaperStyle;     // 0=White, 1=Newsprint, 2=Dark/Inverted
uniform int uViewMode;       // 0=Halftone, 1=Split Compare, 2=Diff Heatmap
uniform int uHasSourceTex;   // 1 if live video source texture is available for split compare
uniform int uMirror;         // 1 if source video is mirrored
uniform int uFillMode;       // 0 = contain (fit), 1 = cover (edge-to-edge full screen)
uniform vec4 uSourceUvRect;  // (offsetX, offsetY, scaleX, scaleY) center-crop rect on uTexSource

uniform vec4 uAnglesCos;     // Precomputed cos(C, M, Y, K) on CPU
uniform vec4 uAnglesSin;     // Precomputed sin(C, M, Y, K) on CPU
uniform float uDotGainGamma; // Precomputed pow(2.0, -dotGain * 1.5) on CPU
uniform float uGcr;          // 0.0 .. 1.0 Gray Component Replacement
uniform float uSplitPos;     // 0.0 .. 1.0 divider position for Split Compare

in vec2 vUv;
out vec4 fragColor;

const float PI = 3.14159265359;
const float CHROMA_ZERO = 128.0 / 255.0;

// Fast algebraic optical gamma (2.0): single MUL / hardware SQRT instead of pow()
vec3 toLinear3(vec3 srgb) {
  vec3 c = clamp(srgb, 0.0, 1.0);
  return c * c;
}

float toLinear1(float srgb) {
  float c = clamp(srgb, 0.0, 1.0);
  return c * c;
}

vec3 toSrgb3(vec3 lin) {
  return sqrt(clamp(lin, 0.0, 1.0));
}

// Standard 8x8 Bayer ordered dither matrix (values 0..63)
float bayer8(ivec2 p) {
  int x = p.x & 7;
  int y = p.y & 7;
  int idx = 0;
  int xc = x ^ y;
  idx |= ((xc >> 2) & 1) << 1;
  idx |= ((y  >> 2) & 1) << 0;
  idx |= ((xc >> 1) & 1) << 3;
  idx |= ((y  >> 1) & 1) << 2;
  idx |= ((xc >> 0) & 1) << 5;
  idx |= ((y  >> 0) & 1) << 4;
  return (float(idx) + 0.5) / 64.0;
}

vec3 sampleDecodedRgb(vec2 uv) {
  float y = texture(uTexY, uv).r;
  if (uColorMode == 0) {
    return vec3(y);
  }
  float cb = texture(uTexCb, uv).r - CHROMA_ZERO;
  float cr = texture(uTexCr, uv).r - CHROMA_ZERO;
  float r = y + 1.5748 * cr;
  float g = y - 0.187324 * cb - 0.468124 * cr;
  float b = y + 1.8556 * cb;
  return clamp(vec3(r, g, b), 0.0, 1.0);
}

// Prepress RGB -> CMYK separation in optical linear light with Skeleton Black GCR.
// Skeleton Black keeps highlights & skin tones free of muddy K dots while giving
// crisp, deep black shadows where all three inks overlap.
vec4 rgbToCmykLinear(vec3 srgb, float gcr) {
  vec3 lin = toLinear3(srgb);
  float c0 = 1.0 - lin.r;
  float m0 = 1.0 - lin.g;
  float y0 = 1.0 - lin.b;
  float kBase = min(c0, min(m0, y0));
  // Ramp K smoothly above highlights (skeleton black curve)
  float kCurve = smoothstep(0.12, 0.86, kBase);
  float k = kBase * kCurve * gcr;
  float inv = 1.0 / max(1.0 - k, 0.0001);
  float c = clamp((c0 - k) * inv, 0.0, 1.0);
  float m = clamp((m0 - k) * inv, 0.0, 1.0);
  float y = clamp((y0 - k) * inv, 0.0, 1.0);
  return vec4(c, m, y, clamp(k, 0.0, 1.0));
}

float applyDotGain(float tone) {
  if (tone <= 0.001) return 0.0;
  if (tone >= 0.999) return 1.0;
  if (abs(uDotGainGamma - 1.0) < 0.001) return tone;
  return clamp(pow(tone, uDotGainGamma), 0.0, 1.0);
}

// Analytic anti-aliased evaluation of industry-standard spot functions.
// `local` is in [-1, 1]^2 inside the rotated halftone cell; `coverage` is ink fraction 0..1.
float evalSpot(vec2 local, float coverage, float cellPitch, vec2 pixelInImg, ivec2 bayerOffset) {
  float t = applyDotGain(coverage);
  if (t <= 0.002) return 0.0;
  if (t >= 0.998) return 1.0;

  // Anti-aliasing width scaled to physical pixel size inside normalized [-1, 1] cell
  float aa = clamp(2.0 / max(cellPitch, 1.0), 0.012, 0.25);

  if (uMaskType == 0) {
    // Area-calibrated PostScript Cosine / Euclidean spot:
    // circular dots in highlights (<50%), checkerboard join at 50%, circular paper holes (>50%).
    float d = 0.5 - 0.25 * (cos(local.x * PI) + cos(local.y * PI));
    float tCal = clamp(t + 0.085 * sin(2.0 * PI * t), 0.0, 1.0);
    return 1.0 - smoothstep(tCal - aa, tCal + aa, d);
  }

  if (uMaskType == 1) {
    // Area-calibrated Round Dot: exact pi*r^2/4 = t up to circle-edge contact (t = pi/4),
    // then smoothly expands into the corners to reach sqrt(2) at t = 1.0.
    float r;
    if (t <= 0.78539816) {
      r = sqrt(t * 1.27323954);
    } else {
      float u = (t - 0.78539816) / (1.0 - 0.78539816);
      r = mix(1.0, 1.41421356, pow(u, 0.65));
    }
    float d = length(local);
    return 1.0 - smoothstep(r - aa, r + aa, d);
  }

  if (uMaskType == 2) {
    // Area-calibrated Commercial Offset Elliptical (Chain) spot:
    // joins along X around 35% and along Y around 65% for smooth midtones.
    float d = 0.5 - 0.25 * (0.7 * cos(local.x * PI) + 1.3 * cos(local.y * PI));
    float tCal = clamp(t + 0.075 * sin(2.0 * PI * t), 0.0, 1.0);
    return 1.0 - smoothstep(tCal - aa, tCal + aa, d);
  }

  if (uMaskType == 3) {
    // Exact area-linear Diamond / Rhomboid spot
    float thresh = t < 0.5 ? sqrt(t * 0.5) : 1.0 - sqrt((1.0 - t) * 0.5);
    float d = 0.5 * (abs(local.x) + abs(local.y));
    return 1.0 - smoothstep(thresh - aa, thresh + aa, d);
  }

  if (uMaskType == 4) {
    // Exact area-linear Line screen (modulated parallel lines)
    float d = abs(local.y);
    return 1.0 - smoothstep(t - aa, t + aa, d);
  }

  // Bayer 8x8 ordered threshold mask with per-plate phase offset to prevent ink stacking
  float bayerScale = max(1.0, cellPitch * 0.25);
  ivec2 bp = ivec2(floor(pixelInImg / bayerScale)) + bayerOffset;
  float threshold = bayer8(bp);
  return t > threshold ? 1.0 : 0.0;
}

// Compute rotated cell coordinates (using CPU-precomputed cos/sin) and sample decoded RGB
// at the exact dot center so every printed dot has one crisp, uniform tone.
void rotatedCellSample(
  vec2 posPx,
  vec2 imgSize,
  float invCellPitch,
  float cellPitch,
  float c,
  float s,
  vec2 phaseOffset,
  out vec2 local,
  out vec3 cellRgb
) {
  // Rotate pixel coordinate into screen lattice space
  vec2 rotP = vec2(c * posPx.x + s * posPx.y, -s * posPx.x + c * posPx.y);
  vec2 cellF = rotP * invCellPitch + phaseOffset;
  vec2 cellIdx = floor(cellF);
  local = (fract(cellF) - 0.5) * 2.0;

  // Map cell center back to image UV space
  vec2 centerRot = (cellIdx + 0.5 - phaseOffset) * cellPitch;
  vec2 centerPx = vec2(c * centerRot.x - s * centerRot.y, s * centerRot.x + c * centerRot.y);
  vec2 cellUv = clamp(centerPx / imgSize, 0.0, 1.0);
  cellRgb = sampleDecodedRgb(cellUv);
}

void main() {
  // Maintain 1:1 square halftone cells using either contain (fit) or cover (full-screen fill)
  float canvasAspect = uCanvasSize.x / uCanvasSize.y;
  float gridAspect = uGridSize.x / uGridSize.y;

  vec2 imgSize;
  if (uFillMode != 0) {
    // Cover: fill entire canvas edge-to-edge (no black bars on portrait mobile screens)
    if (canvasAspect > gridAspect) {
      imgSize = vec2(uCanvasSize.x, uCanvasSize.x / gridAspect);
    } else {
      imgSize = vec2(uCanvasSize.y * gridAspect, uCanvasSize.y);
    }
  } else {
    // Contain: fit full frame cleanly inside canvas
    if (canvasAspect > gridAspect) {
      imgSize = vec2(uCanvasSize.y * gridAspect, uCanvasSize.y);
    } else {
      imgSize = vec2(uCanvasSize.x, uCanvasSize.x / gridAspect);
    }
  }
  vec2 imgOrigin = 0.5 * (uCanvasSize - imgSize);

  // Convert gl_FragCoord (origin bottom-left) to top-left image coordinates
  vec2 topLeftPx = vec2(gl_FragCoord.x, uCanvasSize.y - gl_FragCoord.y);
  vec2 posPx = topLeftPx - imgOrigin;

  if (posPx.x < 0.0 || posPx.y < 0.0 || posPx.x > imgSize.x || posPx.y > imgSize.y) {
    fragColor = vec4(0.055, 0.058, 0.068, 1.0);
    return;
  }

  vec2 imgUv = posPx / imgSize;
  float cellPitch = imgSize.x / uGridSize.x;
  float invCellPitch = 1.0 / cellPitch;

  // Split Compare mode: left side shows source video (or decoded continuous tone)
  if (uViewMode == 1) {
    float splitPx = uFillMode != 0
      ? (uSplitPos * uCanvasSize.x - imgOrigin.x)
      : (uSplitPos * imgSize.x);
    if (abs(posPx.x - splitPx) < 1.5) {
      fragColor = vec4(0.95, 0.35, 0.25, 1.0);
      return;
    }
    if (posPx.x < splitPx) {
      vec3 srcRgb;
      if (uHasSourceTex != 0) {
        vec2 sUv = uSourceUvRect.xy + vec2(uMirror != 0 ? (1.0 - imgUv.x) : imgUv.x, imgUv.y) * uSourceUvRect.zw;
        srcRgb = texture(uTexSource, sUv).rgb;
      } else {
        srcRgb = sampleDecodedRgb(imgUv);
      }
      fragColor = vec4(srcRgb, 1.0);
      return;
    }
  }

  // Paper stock & ink colors (sRGB)
  vec3 paperSrgb = vec3(0.985, 0.985, 0.982);
  vec3 monoInkSrgb = vec3(0.06, 0.065, 0.075);
  bool invertMono = false;
  if (uPaperStyle == 1) {
    paperSrgb = vec3(0.945, 0.918, 0.855); // Warm newsprint
    monoInkSrgb = vec3(0.10, 0.095, 0.088);
  } else if (uPaperStyle == 2) {
    paperSrgb = vec3(0.07, 0.075, 0.09);   // Dark stock
    monoInkSrgb = vec3(0.96, 0.965, 0.98);
    invertMono = true;
  }

  vec3 outColor = paperSrgb;

  if (uColorMode == 0) {
    // Monochrome K plate at standard angle (default 45 deg)
    vec2 localK;
    vec3 rgbK;
    rotatedCellSample(
      posPx, imgSize, invCellPitch, cellPitch,
      uAnglesCos.w, uAnglesSin.w, vec2(0.0), localK, rgbK
    );
    float linY = toLinear1(rgbK.r);
    float coverage = invertMono ? linY : (1.0 - linY);
    float kDot = evalSpot(localK, coverage, cellPitch, posPx, ivec2(0, 0));

    // Blend in optical linear light so dot edges anti-alias accurately
    vec3 paperLin = toLinear3(paperSrgb);
    vec3 inkLin = toLinear3(monoInkSrgb);
    outColor = toSrgb3(mix(paperLin, inkLin, kDot));
  } else {
    // 4-plate CMYK offset rosette (C=15°, M=75°, Y=0°, K=45°) with clear-centered phase offsets
    vec2 localC, localM, localY, localK;
    vec3 rgbC, rgbM, rgbY, rgbK;

    rotatedCellSample(
      posPx, imgSize, invCellPitch, cellPitch,
      uAnglesCos.x, uAnglesSin.x, vec2(0.0, 0.0), localC, rgbC
    );
    rotatedCellSample(
      posPx, imgSize, invCellPitch, cellPitch,
      uAnglesCos.y, uAnglesSin.y, vec2(0.33, 0.17), localM, rgbM
    );
    rotatedCellSample(
      posPx, imgSize, invCellPitch, cellPitch,
      uAnglesCos.z, uAnglesSin.z, vec2(0.17, 0.67), localY, rgbY
    );
    rotatedCellSample(
      posPx, imgSize, invCellPitch, cellPitch,
      uAnglesCos.w, uAnglesSin.w, vec2(0.5, 0.5), localK, rgbK
    );

    if (uPaperStyle == 2) {
      // Dark-mode additive RGB screen (each channel at its own angled lattice)
      float rDot = evalSpot(localC, toLinear1(rgbC.r), cellPitch, posPx, ivec2(0, 0));
      float gDot = evalSpot(localM, toLinear1(rgbM.g), cellPitch, posPx, ivec2(4, 0));
      float bDot = evalSpot(localY, toLinear1(rgbY.b), cellPitch, posPx, ivec2(0, 4));

      vec3 accumLin = toLinear3(paperSrgb);
      accumLin += vec3(0.95, 0.05, 0.04) * rDot;
      accumLin += vec3(0.04, 0.95, 0.09) * gDot;
      accumLin += vec3(0.05, 0.14, 0.98) * bDot;
      outColor = toSrgb3(accumLin);
    } else {
      float cVal = rgbToCmykLinear(rgbC, uGcr).x;
      float mVal = rgbToCmykLinear(rgbM, uGcr).y;
      float yVal = rgbToCmykLinear(rgbY, uGcr).z;
      float kVal = rgbToCmykLinear(rgbK, uGcr).w;

      float cDot = evalSpot(localC, cVal, cellPitch, posPx, ivec2(0, 0));
      float mDot = evalSpot(localM, mVal, cellPitch, posPx, ivec2(4, 0));
      float yDot = evalSpot(localY, yVal, cellPitch, posPx, ivec2(0, 4));
      float kDot = evalSpot(localK, kVal, cellPitch, posPx, ivec2(4, 4));

      // Calibrated linear-light subtractive process inks (tuned for gamma 2.0)
      vec3 cInkLin = vec3(0.005, 0.82, 0.95);
      vec3 mInkLin = vec3(0.94, 0.010, 0.75);
      vec3 yInkLin = vec3(0.99, 0.94, 0.006);
      vec3 kInkLin = vec3(0.008, 0.008, 0.010);

      vec3 colLin = toLinear3(paperSrgb);
      colLin *= mix(vec3(1.0), cInkLin, cDot);
      colLin *= mix(vec3(1.0), mInkLin, mDot);
      colLin *= mix(vec3(1.0), yInkLin, yDot);
      colLin *= mix(vec3(1.0), kInkLin, kDot);

      outColor = toSrgb3(colLin);
    }
  }

  // Diff Heatmap inspection overlay: highlights cells updated by the latest P-frame
  if (uViewMode == 2) {
    float changed = texture(uTexDiff, imgUv).r;
    vec3 dimmed = mix(outColor, vec3(0.08, 0.09, 0.12), 0.45);
    vec3 heat = vec3(1.0, 0.38, 0.12);
    outColor = mix(dimmed, heat, changed * 0.72);
  }

  fragColor = vec4(outColor, 1.0);
}
