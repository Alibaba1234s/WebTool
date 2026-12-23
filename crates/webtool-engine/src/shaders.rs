/// Quality preset controlling optical flow search radius, bilateral passes, and occlusion bias.
#[repr(u32)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QualityPreset {
    Flow = 0,
    Balanced = 1,
    Crisp = 2,
    Ultra = 3,
}

impl QualityPreset {
    /// Converts a raw FFI integer into a `QualityPreset`, defaulting unknown values to `Balanced`.
    pub fn from_u32(v: u32) -> Self {
        match v {
            0 => Self::Flow,
            2 => Self::Crisp,
            3 => Self::Ultra,
            _ => Self::Balanced,
        }
    }
}

/// Shader tuning uniforms derived from preset and user sliders.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ShaderUniforms {
    pub search_radius: f32,
    pub flow_scale: f32,
    pub occlusion_bias: f32,
    pub sharpen_amount: f32,
    pub bilateral_passes: u32,
}

const VERT_QUAD: &str = "\
#version 300 es
precision highp float;

layout(location = 0) in vec2 aPos;
out vec2 vUv;

void main() {
    vUv = aPos * 0.5 + 0.5;
    gl_Position = vec4(aPos, 0.0, 1.0);
}
";

const FRAG_LUMA_PYRAMID: &str = "\
#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uSource;
uniform vec2 uTexelSize;

float rec709Luma(vec3 rgb) {
    return dot(rgb, vec3(0.2126, 0.7152, 0.0722));
}

// Samples native top-down zero-copy video textures (UNPACK_FLIP_Y_WEBGL = false)
// into upright FBO coordinates so optical-flow passes remain bottom-left oriented.
vec2 toVideoUv(vec2 uv) {
    return vec2(uv.x, 1.0 - uv.y);
}

void main() {
    vec2 uv = clamp(vUv, vec2(0.0), vec2(1.0));
    float lC = rec709Luma(texture(uSource, toVideoUv(uv)).rgb);
    float lL = rec709Luma(texture(uSource, toVideoUv(clamp(uv - vec2(uTexelSize.x, 0.0), vec2(0.0), vec2(1.0)))).rgb);
    float lR = rec709Luma(texture(uSource, toVideoUv(clamp(uv + vec2(uTexelSize.x, 0.0), vec2(0.0), vec2(1.0)))).rgb);
    float lD = rec709Luma(texture(uSource, toVideoUv(clamp(uv - vec2(0.0, uTexelSize.y), vec2(0.0), vec2(1.0)))).rgb);
    float lU = rec709Luma(texture(uSource, toVideoUv(clamp(uv + vec2(0.0, uTexelSize.y), vec2(0.0), vec2(1.0)))).rgb);

    float dx = clamp(lR - lL, -1.0, 1.0);
    float dy = clamp(lU - lD, -1.0, 1.0);

    fragColor = vec4(clamp(lC, 0.0, 1.0), dx * 0.5 + 0.5, dy * 0.5 + 0.5, 1.0);
}
";

const FRAG_OPTICAL_FLOW: &str = "\
#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uLumaPrev;
uniform sampler2D uLumaCurr;
uniform vec2 uTexelSize;
uniform float uSearchRadius;
uniform float uMaxFlow;

float sampleCrossCost(sampler2D texA, sampler2D texB, vec2 uvA, vec2 uvB, vec2 texel) {
    float cost = 0.0;
    float weightSum = 0.0;
    for (int i = 0; i < 5; i++) {
        vec2 off = vec2(0.0);
        float w = 1.0;
        if (i == 0) {
            w = 1.5;
        } else if (i == 1) {
            off = vec2(-texel.x, 0.0);
        } else if (i == 2) {
            off = vec2(texel.x, 0.0);
        } else if (i == 3) {
            off = vec2(0.0, -texel.y);
        } else {
            off = vec2(0.0, texel.y);
        }
        vec3 sA = texture(texA, clamp(uvA + off, vec2(0.0), vec2(1.0))).rgb;
        vec3 sB = texture(texB, clamp(uvB + off, vec2(0.0), vec2(1.0))).rgb;
        float lumaDiff = abs(sA.r - sB.r);
        vec2 gradDiff = abs(sA.gb - sB.gb);
        cost += w * (lumaDiff + 0.35 * (gradDiff.x + gradDiff.y));
        weightSum += w;
    }
    return cost / weightSum;
}

float samplePatchCost(sampler2D texA, sampler2D texB, vec2 uvA, vec2 uvB, vec2 texel) {
    float cost = 0.0;
    float weightSum = 0.0;
    for (int oy = -1; oy <= 1; oy++) {
        for (int ox = -1; ox <= 1; ox++) {
            vec2 off = vec2(float(ox), float(oy)) * texel;
            vec3 sA = texture(texA, clamp(uvA + off, vec2(0.0), vec2(1.0))).rgb;
            vec3 sB = texture(texB, clamp(uvB + off, vec2(0.0), vec2(1.0))).rgb;
            float lumaDiff = abs(sA.r - sB.r);
            vec2 gradDiff = abs(sA.gb - sB.gb);
            float w = (ox == 0 && oy == 0) ? 1.5 : 1.0;
            cost += w * (lumaDiff + 0.35 * (gradDiff.x + gradDiff.y));
            weightSum += w;
        }
    }
    return cost / weightSum;
}

float symmetricCrossCost(vec2 uv, vec2 dispPx, vec2 texel) {
    vec2 halfUv = 0.5 * dispPx * texel;
    return sampleCrossCost(uLumaPrev, uLumaCurr, uv - halfUv, uv + halfUv, texel);
}

float symmetricCost(vec2 uv, vec2 dispPx, vec2 texel) {
    vec2 halfUv = 0.5 * dispPx * texel;
    return samplePatchCost(uLumaPrev, uLumaCurr, uv - halfUv, uv + halfUv, texel);
}

vec2 refineDirectional(
    sampler2D texA,
    sampler2D texB,
    vec2 anchorUv,
    vec2 initFlow,
    float initCost,
    float dirSign,
    float maxFlow,
    float stepPx,
    vec2 texel
) {
    vec2 bestFlow = clamp(initFlow, vec2(-maxFlow), vec2(maxFlow));
    float bestCost = initCost;

    vec2 center = bestFlow;
    for (int i = 0; i < 4; i++) {
        vec2 delta = vec2(0.0);
        if (i == 0) {
            delta = vec2(-stepPx, 0.0);
        } else if (i == 1) {
            delta = vec2(stepPx, 0.0);
        } else if (i == 2) {
            delta = vec2(0.0, -stepPx);
        } else {
            delta = vec2(0.0, stepPx);
        }
        vec2 cand = clamp(center + delta, vec2(-maxFlow), vec2(maxFlow));
        float c = sampleCrossCost(
            texA,
            texB,
            anchorUv,
            clamp(anchorUv + dirSign * cand * texel, vec2(0.0), vec2(1.0)),
            texel
        );
        if (c < bestCost - 0.0005) {
            bestCost = c;
            bestFlow = cand;
        }
    }
    return bestFlow;
}

void main() {
    vec2 uv = clamp(vUv, vec2(0.0), vec2(1.0));
    float safeMaxFlow = max(uMaxFlow, 1.0);
    float rCoarse = max(1.0, min(uSearchRadius, safeMaxFlow));
    float rMid = max(1.0, rCoarse * 0.5);

    vec2 bestFlow = vec2(0.0);
    float zeroCost = symmetricCrossCost(uv, bestFlow, uTexelSize);
    float bestCost = zeroCost;

    for (int dy = -1; dy <= 1; dy++) {
        for (int dx = -1; dx <= 1; dx++) {
            if (dx == 0 && dy == 0) {
                continue;
            }
            vec2 cand = clamp(
                vec2(float(dx), float(dy)) * rCoarse,
                vec2(-safeMaxFlow),
                vec2(safeMaxFlow)
            );
            float c = symmetricCrossCost(uv, cand, uTexelSize);
            if (c < bestCost) {
                bestCost = c;
                bestFlow = cand;
            }
        }
    }

    vec2 midCenter = bestFlow;
    for (int dy = -1; dy <= 1; dy++) {
        for (int dx = -1; dx <= 1; dx++) {
            if (dx == 0 && dy == 0) {
                continue;
            }
            vec2 cand = clamp(
                midCenter + vec2(float(dx), float(dy)) * rMid,
                vec2(-safeMaxFlow),
                vec2(safeMaxFlow)
            );
            float c = symmetricCrossCost(uv, cand, uTexelSize);
            if (c < bestCost) {
                bestCost = c;
                bestFlow = cand;
            }
        }
    }

    if (rMid >= 3.0) {
        float rQuarter = max(2.0, rMid * 0.5);
        vec2 quarterCenter = bestFlow;
        for (int dy = -1; dy <= 1; dy++) {
            for (int dx = -1; dx <= 1; dx++) {
                if (dx == 0 && dy == 0) {
                    continue;
                }
                vec2 cand = clamp(
                    quarterCenter + vec2(float(dx), float(dy)) * rQuarter,
                    vec2(-safeMaxFlow),
                    vec2(safeMaxFlow)
                );
                float c = symmetricCrossCost(uv, cand, uTexelSize);
                if (c < bestCost) {
                    bestCost = c;
                    bestFlow = cand;
                }
            }
        }
    }

    vec2 fineCenter = bestFlow;
    float costC = symmetricCost(uv, fineCenter, uTexelSize);
    bestCost = costC;
    float costL = costC;
    float costR = costC;
    float costD = costC;
    float costU = costC;

    for (int dy = -1; dy <= 1; dy++) {
        for (int dx = -1; dx <= 1; dx++) {
            if (dx == 0 && dy == 0) {
                continue;
            }
            vec2 cand = clamp(
                fineCenter + vec2(float(dx), float(dy)),
                vec2(-safeMaxFlow),
                vec2(safeMaxFlow)
            );
            float c = symmetricCost(uv, cand, uTexelSize);
            if (dx == -1 && dy == 0) {
                costL = c;
            } else if (dx == 1 && dy == 0) {
                costR = c;
            } else if (dx == 0 && dy == -1) {
                costD = c;
            } else if (dx == 0 && dy == 1) {
                costU = c;
            }
            if (c < bestCost) {
                bestCost = c;
                bestFlow = cand;
            }
        }
    }

    vec2 subOffset = vec2(0.0);
    if (length(bestFlow - fineCenter) < 0.01) {
        float denomX = costL - 2.0 * costC + costR;
        float denomY = costD - 2.0 * costC + costU;
        if (denomX > 1e-5) {
            subOffset.x = clamp(0.5 * (costL - costR) / denomX, -0.5, 0.5);
        }
        if (denomY > 1e-5) {
            subOffset.y = clamp(0.5 * (costD - costU) / denomY, -0.5, 0.5);
        }
    } else {
        float fC = bestCost;
        float fL = symmetricCost(uv, clamp(bestFlow + vec2(-1.0, 0.0), vec2(-safeMaxFlow), vec2(safeMaxFlow)), uTexelSize);
        float fR = symmetricCost(uv, clamp(bestFlow + vec2(1.0, 0.0), vec2(-safeMaxFlow), vec2(safeMaxFlow)), uTexelSize);
        float fD = symmetricCost(uv, clamp(bestFlow + vec2(0.0, -1.0), vec2(-safeMaxFlow), vec2(safeMaxFlow)), uTexelSize);
        float fU = symmetricCost(uv, clamp(bestFlow + vec2(0.0, 1.0), vec2(-safeMaxFlow), vec2(safeMaxFlow)), uTexelSize);
        float fDenomX = fL - 2.0 * fC + fR;
        float fDenomY = fD - 2.0 * fC + fU;
        if (fDenomX > 1e-5) {
            subOffset.x = clamp(0.5 * (fL - fR) / fDenomX, -0.5, 0.5);
        }
        if (fDenomY > 1e-5) {
            subOffset.y = clamp(0.5 * (fD - fU) / fDenomY, -0.5, 0.5);
        }
    }
    bestFlow = clamp(bestFlow + subOffset, vec2(-safeMaxFlow), vec2(safeMaxFlow));

    float bestCrossCost = symmetricCrossCost(uv, bestFlow, uTexelSize);
    if (zeroCost <= bestCrossCost + 0.002) {
        bestFlow = vec2(0.0);
        bestCrossCost = zeroCost;
    }

    vec2 halfBestUv = 0.5 * bestFlow * uTexelSize;
    vec2 prevAnchor = clamp(uv - halfBestUv, vec2(0.0), vec2(1.0));
    vec2 currAnchor = clamp(uv + halfBestUv, vec2(0.0), vec2(1.0));
    float fbStep = max(1.0, rCoarse * 0.33);
    vec2 fwdFlow = refineDirectional(uLumaPrev, uLumaCurr, prevAnchor, bestFlow, bestCrossCost, 1.0, safeMaxFlow, fbStep, uTexelSize);
    vec2 bwdFlow = refineDirectional(uLumaCurr, uLumaPrev, currAnchor, bestFlow, bestCrossCost, -1.0, safeMaxFlow, fbStep, uTexelSize);

    float fbErr = length(fwdFlow - bwdFlow) / safeMaxFlow;
    float photoConf = exp(-min(bestCrossCost, 1.0) * 6.0);
    float fbConf = 1.0 - smoothstep(0.06, 0.35, fbErr);
    float confidence = clamp(photoConf * fbConf, 0.0, 1.0);

    vec2 encoded = clamp(bestFlow / safeMaxFlow, vec2(-1.0), vec2(1.0)) * 0.5 + 0.5;
    fragColor = vec4(encoded, confidence, 1.0);
}
";

const FRAG_FLOW_SMOOTH: &str = "\
#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uFlow;
uniform sampler2D uLumaCurr;
uniform vec2 uTexelSize;

vec2 decodeFlow(vec2 rg) {
    vec2 f = rg * 2.0 - 1.0;
    if (abs(f.x) < 0.006) {
        f.x = 0.0;
    }
    if (abs(f.y) < 0.006) {
        f.y = 0.0;
    }
    return f;
}

void main() {
    vec2 uv = clamp(vUv, vec2(0.0), vec2(1.0));
    vec4 centerRaw = texture(uFlow, uv);
    vec2 centerFlow = decodeFlow(centerRaw.rg);
    float centerConf = centerRaw.b;
    float centerLuma = texture(uLumaCurr, uv).r;

    vec2 sumFlow = vec2(0.0);
    float sumConf = 0.0;
    float sumW = 0.0;

    for (int i = 0; i < 5; i++) {
        vec2 offset = vec2(0.0);
        float spatialW = 1.0;
        if (i == 1) {
            offset = vec2(-uTexelSize.x, 0.0);
            spatialW = 0.85;
        } else if (i == 2) {
            offset = vec2(uTexelSize.x, 0.0);
            spatialW = 0.85;
        } else if (i == 3) {
            offset = vec2(0.0, -uTexelSize.y);
            spatialW = 0.85;
        } else if (i == 4) {
            offset = vec2(0.0, uTexelSize.y);
            spatialW = 0.85;
        }

        vec2 tapUv = clamp(uv + offset, vec2(0.0), vec2(1.0));
        vec4 tapRaw = texture(uFlow, tapUv);
        vec2 tapFlow = decodeFlow(tapRaw.rg);
        float tapConf = tapRaw.b;
        float tapLuma = texture(uLumaCurr, tapUv).r;

        float lumaDiff = abs(tapLuma - centerLuma);
        float lumaW = exp(-(lumaDiff * lumaDiff) / (2.0 * 0.055 * 0.055));
        float w = spatialW * lumaW * max(tapConf, 0.05);

        sumFlow += tapFlow * w;
        sumConf += tapConf * w;
        sumW += w;
    }

    vec2 outFlow = (sumW > 1e-5) ? (sumFlow / sumW) : centerFlow;
    float outConf = (sumW > 1e-5) ? (sumConf / sumW) : centerConf;

    fragColor = vec4(
        clamp(outFlow, vec2(-1.0), vec2(1.0)) * 0.5 + 0.5,
        clamp(outConf, 0.0, 1.0),
        1.0
    );
}
";

const FRAG_SYNTHESIZE: &str = "\
#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uPrevFrame;
uniform sampler2D uCurrFrame;
uniform sampler2D uFlow;
uniform sampler2D uSceneCut;
uniform vec2 uTexelSize;
uniform float uAlpha;
uniform float uFlowScale;
uniform float uMaxFlow;
uniform float uOcclusionBias;
uniform float uSharpen;
uniform float uSplitEnabled;
uniform float uSplitPos;

vec2 decodeFlow(vec2 rg) {
    vec2 f = rg * 2.0 - 1.0;
    if (abs(f.x) < 0.006) {
        f.x = 0.0;
    }
    if (abs(f.y) < 0.006) {
        f.y = 0.0;
    }
    return f;
}

vec2 toVideoUv(vec2 uv) {
    return vec2(uv.x, 1.0 - uv.y);
}

vec3 sampleWarped(vec2 uvPrev, vec2 uvCurr, vec2 offset, float alpha) {
    vec3 p = texture(uPrevFrame, toVideoUv(clamp(uvPrev + offset, vec2(0.0), vec2(1.0)))).rgb;
    vec3 c = texture(uCurrFrame, toVideoUv(clamp(uvCurr + offset, vec2(0.0), vec2(1.0)))).rgb;
    return mix(p, c, alpha);
}

void main() {
    vec2 uv = clamp(vUv, vec2(0.0), vec2(1.0));
    vec2 vVideoUv = toVideoUv(uv);
    vec3 rawPrev = texture(uPrevFrame, vVideoUv).rgb;
    vec3 rawCurr = texture(uCurrFrame, vVideoUv).rgb;

    float gpuSceneCut = texture(uSceneCut, vec2(0.5)).r;
    vec3 color = rawCurr;

    if (gpuSceneCut < 0.5) {
        vec4 flowRaw = texture(uFlow, uv);
        vec2 flowNorm = decodeFlow(flowRaw.rg);
        float conf = flowRaw.b;

        float alpha = clamp(uAlpha, 0.0, 1.0);
        float flowScale = clamp(uFlowScale, 0.0, 1.0);
        vec2 flowUv = flowNorm * max(uMaxFlow, 0.0) * flowScale * uTexelSize;

        vec2 uvPrev = clamp(uv - alpha * flowUv, vec2(0.0), vec2(1.0));
        vec2 uvCurr = clamp(uv + (1.0 - alpha) * flowUv, vec2(0.0), vec2(1.0));

        vec3 colPrev = texture(uPrevFrame, toVideoUv(uvPrev)).rgb;
        vec3 colCurr = texture(uCurrFrame, toVideoUv(uvCurr)).rgb;
        vec3 warped = mix(colPrev, colCurr, alpha);

        float nearCurr = smoothstep(0.35, 0.65, alpha);
        vec3 fallback = mix(rawPrev, rawCurr, nearCurr);

        float occBias = clamp(uOcclusionBias, 0.0, 1.0);
        float confOcc = (1.0 - conf) * clamp(occBias * 2.0, 0.0, 1.0);
        float photoDiff = length(colPrev - colCurr);
        float photoOcc = smoothstep(0.18, 0.55, photoDiff) * occBias;
        float occBlend = clamp(max(confOcc, photoOcc), 0.0, 1.0);

        color = mix(warped, fallback, occBlend);

        if (uSharpen > 0.001) {
            float sharp = clamp(uSharpen, 0.0, 1.0);
            vec3 n = sampleWarped(uvPrev, uvCurr, vec2(0.0, uTexelSize.y), alpha);
            vec3 s = sampleWarped(uvPrev, uvCurr, vec2(0.0, -uTexelSize.y), alpha);
            vec3 e = sampleWarped(uvPrev, uvCurr, vec2(uTexelSize.x, 0.0), alpha);
            vec3 w = sampleWarped(uvPrev, uvCurr, vec2(-uTexelSize.x, 0.0), alpha);

            vec3 mn = min(warped, min(min(n, s), min(e, w)));
            vec3 mx = max(warped, max(max(n, s), max(e, w)));
            vec3 amp = clamp(min(mn, vec3(1.0) - mx) / max(mx, vec3(1e-4)), vec3(0.0), vec3(1.0));
            amp = sqrt(amp);

            vec3 k = amp * (-mix(0.125, 0.2, sharp) * sharp);
            vec3 sharpened = clamp(
                (warped + k * (n + s + e + w)) / (vec3(1.0) + 4.0 * k),
                vec3(0.0),
                vec3(1.0)
            );
            color = mix(sharpened, fallback, occBlend);
        }
    }

    if (uSplitEnabled > 0.5) {
        float splitX = clamp(uSplitPos, 0.0, 1.0);
        vec3 sideCol = (uv.x < splitX) ? rawCurr : color;
        float dist = abs(uv.x - splitX);
        float seamMask = 1.0 - smoothstep(0.35 * uTexelSize.x, 1.15 * uTexelSize.x, dist);
        color = mix(sideCol, vec3(1.0, 0.353, 0.173), seamMask);
    }

    fragColor = vec4(clamp(color, vec3(0.0), vec3(1.0)), 1.0);
}
";

// 1x1 GPU-native scene-cut detector (48 stratified luma samples, zero CPU readback).
const FRAG_SCENE_CUT: &str = "\
#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uLumaPrev;
uniform sampler2D uLumaCurr;
uniform float uSensitivity;

void main() {
    float madSum = 0.0;
    float prevSum = 0.0;
    float currSum = 0.0;

    for (int y = 0; y < 6; y++) {
        float fy = (float(y) + 0.5) / 6.0;
        for (int x = 0; x < 8; x++) {
            float fx = (float(x) + 0.5) / 8.0;
            vec2 sampleUv = vec2(fx, fy);
            float p = texture(uLumaPrev, sampleUv).r;
            float c = texture(uLumaCurr, sampleUv).r;
            madSum += abs(c - p);
            prevSum += p;
            currSum += c;
        }
    }

    float mad = madSum / 48.0;
    float meanShift = abs(currSum - prevSum) / 48.0;
    float sens = clamp(uSensitivity, 0.0, 1.0);
    float madThresh = (68.0 - sens * 48.0) / 255.0;
    float meanThresh = (54.0 - sens * 36.0) / 255.0;
    float isCut = (mad >= madThresh || meanShift >= meanThresh) ? 1.0 : 0.0;

    fragColor = vec4(isCut, clamp(mad, 0.0, 1.0), clamp(meanShift, 0.0, 1.0), 1.0);
}
";

fn clamp01(v: f32) -> f32 {
    if v.is_finite() {
        v.clamp(0.0, 1.0)
    } else {
        0.0
    }
}

/// Computes optical-flow and synthesis uniforms for the given preset and user settings.
pub fn compute_uniforms(
    preset: QualityPreset,
    motion_strength: f32,
    sharpness: f32,
) -> ShaderUniforms {
    let (search_radius, bilateral_passes, occlusion_bias) = match preset {
        QualityPreset::Ultra => (8.0, 3, 0.18),
        QualityPreset::Flow => (6.0, 2, 0.22),
        QualityPreset::Balanced => (4.0, 1, 0.30),
        QualityPreset::Crisp => (2.5, 1, 0.42),
    };

    ShaderUniforms {
        search_radius,
        flow_scale: clamp01(motion_strength),
        occlusion_bias,
        sharpen_amount: clamp01(sharpness) * 0.65,
        bilateral_passes,
    }
}

/// Returns the GLSL ES 3.00 source string for shader ID `0..=5`, or `""` for unknown IDs.
pub fn shader_source(id: u32) -> &'static str {
    match id {
        0 => VERT_QUAD,
        1 => FRAG_LUMA_PYRAMID,
        2 => FRAG_OPTICAL_FLOW,
        3 => FRAG_FLOW_SMOOTH,
        4 => FRAG_SYNTHESIZE,
        5 => FRAG_SCENE_CUT,
        _ => "",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn returns_valid_glsl_es_300_sources_and_preset_uniforms() {
        for id in 0..=5 {
            let src = shader_source(id);
            assert!(
                src.starts_with("#version 300 es"),
                "shader {id} missing #version 300 es header"
            );
            assert!(
                src.contains("void main()"),
                "shader {id} missing void main()"
            );
            if id >= 1 {
                assert!(
                    src.contains("precision highp float;"),
                    "fragment shader {id} missing precision highp float;"
                );
                assert!(
                    src.contains("out vec4 fragColor;"),
                    "fragment shader {id} missing out vec4 fragColor;"
                );
            }
        }
        assert_eq!(shader_source(6), "");
        assert_eq!(shader_source(u32::MAX), "");

        let ultra = compute_uniforms(QualityPreset::Ultra, 0.85, 0.5);
        let flow = compute_uniforms(QualityPreset::Flow, 0.85, 0.5);
        let balanced = compute_uniforms(QualityPreset::Balanced, 0.85, 0.5);
        let crisp = compute_uniforms(QualityPreset::Crisp, 0.85, 0.5);

        assert!(ultra.search_radius > flow.search_radius);
        assert!(flow.search_radius > balanced.search_radius);
        assert!(balanced.search_radius > crisp.search_radius);
        assert_eq!(ultra.search_radius, 8.0);
        assert_eq!(ultra.bilateral_passes, 3);
        assert_eq!(ultra.occlusion_bias, 0.18);
        assert_eq!(flow.search_radius, 6.0);
        assert_eq!(flow.bilateral_passes, 2);
        assert_eq!(flow.occlusion_bias, 0.22);
        assert_eq!(balanced.search_radius, 4.0);
        assert_eq!(balanced.bilateral_passes, 1);
        assert_eq!(balanced.occlusion_bias, 0.30);
        assert_eq!(crisp.search_radius, 2.5);
        assert_eq!(crisp.bilateral_passes, 1);
        assert_eq!(crisp.occlusion_bias, 0.42);
        assert!((balanced.flow_scale - 0.85).abs() < 1e-6);
        assert!((balanced.sharpen_amount - 0.325).abs() < 1e-6);

        let clamped = compute_uniforms(QualityPreset::from_u32(99), 2.5, -1.0);
        assert_eq!(clamped.search_radius, 4.0);
        assert_eq!(clamped.flow_scale, 1.0);
        assert_eq!(clamped.sharpen_amount, 0.0);
    }

    #[test]
    fn flow_shaders_apply_deadzone_endpoint_fb_and_cross_coarse_search() {
        let flow = shader_source(2);
        assert!(flow.contains("float sampleCrossCost("));
        assert!(flow.contains("float samplePatchCost("));
        assert!(flow.contains("vec2 prevAnchor = clamp(uv - halfBestUv"));
        assert!(flow.contains("vec2 currAnchor = clamp(uv + halfBestUv"));
        assert!(
            !flow.contains("0.0015"),
            "refineDirectional must not snap small valid motion to zero"
        );

        let smooth = shader_source(3);
        assert!(smooth.contains("vec2 decodeFlow(vec2 rg)"));
        assert!(smooth.contains("0.006"));
        assert!(smooth.contains("decodeFlow(centerRaw.rg)"));
        assert!(smooth.contains("decodeFlow(tapRaw.rg)"));

        let synth = shader_source(4);
        assert!(synth.contains("vec2 decodeFlow(vec2 rg)"));
        assert!(synth.contains("0.006"));
        assert!(synth.contains("decodeFlow(flowRaw.rg)"));
    }
}
