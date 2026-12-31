// The MSFS 2024 texture settings (<image>.xml, BitmapConfiguration) of a compiled texture.
//
// The package builder stores the bitmap flags of a texture in the KTX2 (ASOBO_flags; the
// .ktx2.json next to it lacks some of them, e.g. NOREDUCE). They are the flags the BitmapSlot
// adds plus those of the UserFlags. Several slots add the same flags: the materials using the
// texture tell them apart, and where they can't, any of them gives the same flags.

// Flags each slot adds, from the slot table in FlightSimulator2024.exe
const Color = ["REDUCE_LESS"];
const Linear = ["NO_GAMMA_CORRECTION"];
const LinearReduceLess = ["NO_GAMMA_CORRECTION", "REDUCE_LESS"];
const Normal = ["NO_GAMMA_CORRECTION", "TANGENT_DXT5N"];
const Comp = ["NO_GAMMA_CORRECTION", "METAL_ROUGH_AO_DATA"];
const Occlusion = ["NO_GAMMA_CORRECTION", "AO_DATA"];
const SlotFlags = {
    DECAL0: Color,
    ADD_DECAL0: Color,
    EMISSIVE: Color,
    DETAILDIFFUSE: Color,
    DIRTOVERLAY: Color,
    METAL_ROUGH_AO: Comp,
    ADD_METAL_ROUGH_AO: Comp,
    NORMAL: Normal,
    ADD_NORMAL: Normal,
    DETAILNORMAL: Normal,
    CLEARCOATNORMAL: Normal,
    WINDSHIELDDETAILNORMAL: Normal,
    SCRATCHESNORMAL: Normal,
    TIREMUDNORMAL: Normal,
    OCCLUSION: Occlusion,
    DETAIL_METAL_ROUGH_AO: Linear,
    BLENDMASK: Linear,
    ALPHABLENDMASK: Linear,
    ANISO_DIR_ROUGH: Linear,
    IRIDESCENTTHICKNESS: Linear,
    WINDSHIELDINSECTSMASK: Linear,
    TIREDETAILS: Linear,
    WIPERMASK: [...Linear, "QUALITY_HIGH"],
    DETAIL: LinearReduceLess,
    DIRTOVERLAY_METAL_ROUGH_AO: LinearReduceLess,
    CLEARCOATCOLORROUGHNESS: [],
    WINDSHIELDINSECTS: []
};

// The slot of a texture no material tells apart, one per set of flags
const DefaultSlots = [
    "DECAL0",
    "METAL_ROUGH_AO",
    "NORMAL",
    "OCCLUSION",
    "DETAIL_METAL_ROUGH_AO",
    "DETAIL",
    "CLEARCOATCOLORROUGHNESS"
];

// Slot of each glTF material texture, as the SDK's exporters assign them. With a blend mask, the
// detail maps are the second layer (ADD_*).
const PropertySlots = {
    baseColorTexture: "DECAL0",
    metallicRoughnessTexture: "METAL_ROUGH_AO",
    normalTexture: "NORMAL",
    emissiveTexture: "EMISSIVE",
    occlusionTexture: "OCCLUSION",
    extraOcclusionTexture: "OCCLUSION",
    detailColorTexture: "DETAILDIFFUSE",
    detailNormalTexture: "DETAILNORMAL",
    detailMetalRoughAOTexture: "DETAIL_METAL_ROUGH_AO",
    blendMaskTexture: "BLENDMASK",
    tireMudCutoutTexture: "BLENDMASK",
    distanceFieldLayerMaskTexture: "BLENDMASK",
    layerColorTexture: "ADD_DECAL0",
    behindWindowMapTexture: "ADD_DECAL0",
    foliageMaskTexture: "ALPHABLENDMASK",
    anisoDirectionRoughnessTexture: "ANISO_DIR_ROUGH",
    iridescentThicknessTexture: "IRIDESCENTTHICKNESS",
    clearcoatColorRoughnessTexture: "CLEARCOATCOLORROUGHNESS",
    clearcoatNormalTexture: "CLEARCOATNORMAL",
    dirtTexture: "DIRTOVERLAY",
    dirtOcclusionRoughnessMetallicTexture: "DIRTOVERLAY_METAL_ROUGH_AO",
    wiperMaskTexture: "WIPERMASK",
    windshieldDetailNormalTexture: "WINDSHIELDDETAILNORMAL",
    scratchesNormalTexture: "SCRATCHESNORMAL",
    windshieldInsectsTexture: "WINDSHIELDINSECTS",
    windshieldInsectsMaskTexture: "WINDSHIELDINSECTSMASK",
    tireDetailsTexture: "TIREDETAILS",
    tireMudNormalTexture: "TIREMUDNORMAL"
};
const BlendMaskedPropertySlots = {
    detailColorTexture: "ADD_DECAL0",
    detailNormalTexture: "ADD_NORMAL",
    detailMetalRoughAOTexture: "ADD_METAL_ROUGH_AO"
};

// Slots without alpha in the SDK's exporters
const NoAlphaSlots = new Set([
    "METAL_ROUGH_AO",
    "ADD_METAL_ROUGH_AO",
    "DETAIL_METAL_ROUGH_AO",
    "OCCLUSION",
    "ANISO_DIR_ROUGH"
]);

// Flags only a slot adds (apart from the undocumented NOGAMMACORRECT user flag, which gives a
// colour slot the flags of DETAIL)
const SlotFlagNames = ["REDUCE_LESS", "NO_GAMMA_CORRECTION", "TANGENT_DXT5N", "METAL_ROUGH_AO_DATA", "AO_DATA"];

/**
 * The slots a glTF material uses its textures for.
 * @param {object} material glTF material JSON
 * @returns {Array<[number, string, object]>} texture index, slot, the texture info it is in
 */
function materialTextureSlots(material) {
    const found = [];
    const visit = (object) => {
        for (const [key, value] of Object.entries(object)) {
            if (value === null || typeof value !== "object" || key === "extras") {
                continue;
            }
            const slot = (object.blendMaskTexture && BlendMaskedPropertySlots[key]) || PropertySlots[key];
            if (slot !== undefined && typeof value.index === "number") {
                found.push([value.index, slot, value]);
            } else {
                visit(value);
            }
        }
    };
    visit(material);
    return found;
}

/**
 * The settings a texture was compiled with.
 * @param {string[]} flags the texture's ASOBO_flags
 * @param {Iterable<string>} usedSlots slots the materials use it for, may be empty
 * @returns {{slot: string, userFlags: string[]}}
 */
function textureSettings(flags, usedSlots) {
    const has = new Set(flags);
    const fits = (slot) => SlotFlagNames.every((flag) => has.has(flag) === SlotFlags[slot].includes(flag));
    // The flags decide: some textures are compiled for another slot than their material's.
    const slot = [...usedSlots].find(fits) ?? DefaultSlots.find(fits);
    if (slot === undefined) {
        throw new Error(`unknown combination of bitmap flags: ${flags.join(", ")}`);
    }

    const userFlags = [];
    if (has.has("QUALITY_HIGH") && !SlotFlags[slot].includes("QUALITY_HIGH")) {
        userFlags.push("QUALITYHIGH");
    }
    if (!has.has("MIPMAP")) {
        userFlags.push("NOMIPMAP");
    }
    if (has.has("NOREDUCE")) {
        userFlags.push("NOREDUCE");
    }
    if (has.has("MIPMAP_ALPHA_PRESERVATION")) {
        userFlags.push("ALPHAPRESERVATION");
    }
    if (has.has("PRECOMPUTED_INV_AVG")) {
        userFlags.push("PRECOMPUTEDINVAVG");
    }
    // the SDK documents that this one must be last
    const anisotropy = flags.map((flag) => /^ANISOTROPIC(\d+)$/.exec(flag)).find((match) => match !== null);
    if (anisotropy) {
        userFlags.push(`ANISOTROPIC=${anisotropy[1]}`);
    }
    return { slot, userFlags };
}

/**
 * The text of <image>.xml for a compiled texture.
 * @param {object} texture
 * @param {string[]} texture.flags ASOBO_flags
 * @param {boolean} texture.hasTransparency whether the builder kept an alpha channel
 * @param {boolean} texture.hasAlpha whether the exported image has an alpha channel
 * @param {Iterable<string>} usedSlots see textureSettings
 */
function textureXml({ flags, hasTransparency, hasAlpha }, usedSlots) {
    const { slot, userFlags } = textureSettings(flags, usedSlots);
    const lines = ["<BitmapConfiguration>", `\t<BitmapSlot>MTL_BITMAP_${slot}</BitmapSlot>`];
    if (userFlags.length > 0) {
        lines.push(`\t<UserFlags Type="_DEFAULT">+${userFlags.join("+")}</UserFlags>`);
    }
    // The build leaves no other trace of ForceNoAlpha than an alpha channel it ignored.
    if (!hasTransparency && (hasAlpha || NoAlphaSlots.has(slot))) {
        lines.push("\t<ForceNoAlpha>true</ForceNoAlpha>");
    }
    lines.push("</BitmapConfiguration>", "");
    return lines.join("\r\n");
}

/** The text of <image>.xml for an image to be compiled for a slot in high quality. */
function sourceTextureXml(slot) {
    const hasTransparency = !NoAlphaSlots.has(slot);
    const flags = [...new Set([...SlotFlags[slot], "MIPMAP", "QUALITY_HIGH"])];
    return textureXml({ flags, hasTransparency, hasAlpha: hasTransparency }, [slot]);
}

export { materialTextureSlots, sourceTextureXml, textureSettings, textureXml };
