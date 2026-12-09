#version 300 es
precision highp float;

uniform sampler2D uSource;
uniform vec2 uGridSize;      // (cols, rows)
uniform int uMirror;         // 1 if horizontal flip
uniform int uPackMode;       // 0 = Mono (4xY/texel), 1 = YCbCr420 atlas, 2 = YCbCr444
uniform vec4 uSourceUvRect;  // (offsetX, offsetY, scaleX, scaleY) center-crop rect into uSource

out vec4 fragColor;

// Anchor neutral chroma at exact byte 128 so zero-chroma grays never drift
const float CHROMA_ZERO = 128.0 / 255.0;

// 4-tap area average inside a single luma cell on top of hardware mipmapped uSource
vec3 sampleCellRgb(int cx, int cy, int maxX, int maxY) {
  float fx = float(min(cx, maxX));
  float fy = float(min(cy, maxY));
  float uRaw = (fx + 0.5) / uGridSize.x;
  float uMir = uMirror != 0 ? (1.0 - uRaw) : uRaw;
  float u = uSourceUvRect.x + uMir * uSourceUvRect.z;
  float v = uSourceUvRect.y + ((fy + 0.5) / uGridSize.y) * uSourceUvRect.w;
  vec2 d = (0.25 / uGridSize) * uSourceUvRect.zw;
  vec3 c0 = texture(uSource, vec2(u - d.x, v - d.y)).rgb;
  vec3 c1 = texture(uSource, vec2(u + d.x, v - d.y)).rgb;
  vec3 c2 = texture(uSource, vec2(u - d.x, v + d.y)).rgb;
  vec3 c3 = texture(uSource, vec2(u + d.x, v + d.y)).rgb;
  return 0.25 * (c0 + c1 + c2 + c3);
}

float sampleLumaCell(int cx, int cy, int maxX, int maxY) {
  vec3 rgb = sampleCellRgb(cx, cy, maxX, maxY);
  return clamp(dot(rgb, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
}

// GPU 2x2 box-averaged chroma for YCbCr 4:2:0 (eliminates CPU chroma downsample loop)
vec2 sampleChroma420(int ccx, int ccy, int maxX, int maxY) {
  int x0 = min(ccx * 2, maxX);
  int x1 = min(x0 + 1, maxX);
  int y0 = min(ccy * 2, maxY);
  int y1 = min(y0 + 1, maxY);

  float u0Raw = (float(x0) + 0.5) / uGridSize.x;
  float u1Raw = (float(x1) + 0.5) / uGridSize.x;
  if (uMirror != 0) {
    u0Raw = 1.0 - u0Raw;
    u1Raw = 1.0 - u1Raw;
  }
  float u0 = uSourceUvRect.x + u0Raw * uSourceUvRect.z;
  float u1 = uSourceUvRect.x + u1Raw * uSourceUvRect.z;
  float v0 = uSourceUvRect.y + ((float(y0) + 0.5) / uGridSize.y) * uSourceUvRect.w;
  float v1 = uSourceUvRect.y + ((float(y1) + 0.5) / uGridSize.y) * uSourceUvRect.w;

  vec3 rgb = 0.25 * (
    texture(uSource, vec2(u0, v0)).rgb +
    texture(uSource, vec2(u1, v0)).rgb +
    texture(uSource, vec2(u0, v1)).rgb +
    texture(uSource, vec2(u1, v1)).rgb
  );

  float y  = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  float cb = CHROMA_ZERO + (rgb.b - y) * (0.5 / (1.0 - 0.0722));
  float cr = CHROMA_ZERO + (rgb.r - y) * (0.5 / (1.0 - 0.2126));
  return clamp(vec2(cb, cr), 0.0, 1.0);
}

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  int cols = int(uGridSize.x);
  int rows = int(uGridSize.y);
  int maxX = cols - 1;
  int maxY = rows - 1;

  if (uPackMode == 2) {
    // YCbCr 4:4:4: 1 cell per RGBA8 texel (Y, Cb, Cr, 1)
    vec3 rgb = sampleCellRgb(p.x, p.y, maxX, maxY);
    float y  = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
    float cb = CHROMA_ZERO + (rgb.b - y) * (0.5 / (1.0 - 0.0722));
    float cr = CHROMA_ZERO + (rgb.r - y) * (0.5 / (1.0 - 0.2126));
    fragColor = vec4(clamp(y, 0.0, 1.0), clamp(cb, 0.0, 1.0), clamp(cr, 0.0, 1.0), 1.0);
    return;
  }

  if (uPackMode == 0 || p.y < rows) {
    // Mono or top Y-region of YCbCr 4:2:0 atlas: pack 4 horizontal luma cells into RGBA8
    int baseX = p.x * 4;
    float y0 = sampleLumaCell(baseX,     p.y, maxX, maxY);
    float y1 = sampleLumaCell(baseX + 1, p.y, maxX, maxY);
    float y2 = sampleLumaCell(baseX + 2, p.y, maxX, maxY);
    float y3 = sampleLumaCell(baseX + 3, p.y, maxX, maxY);
    fragColor = vec4(y0, y1, y2, y3);
    return;
  }

  // Bottom chroma-region of YCbCr 4:2:0 atlas: pack 2 (Cb, Cr) pairs into RGBA8
  int ccy = p.y - rows;
  int baseCx = p.x * 2;
  vec2 c0 = sampleChroma420(baseCx,     ccy, maxX, maxY);
  vec2 c1 = sampleChroma420(baseCx + 1, ccy, maxX, maxY);
  fragColor = vec4(c0.x, c0.y, c1.x, c1.y);
}
