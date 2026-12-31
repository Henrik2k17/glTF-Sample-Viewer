// "Create livery": an MSFS 2024 SDK project with a new livery for the aircraft of the loaded
// package, to be built in the simulator's Project Editor or with fspackagetool.
//
// A livery package only holds SimObjects/<category>/<aircraft>/liveries/<creator>/<livery>/; the
// equal path is what adds it to the aircraft. The new livery starts as a copy of a base livery:
// its livery.cfg settings, its models (decals; the builder takes compiled ones as they are) and
// the selected textures. All other textures come from the aircraft, by name.

import { SourceTexture, normalizePath, parseCfg } from "./msfs_package.js";

const CompiledTexture = /\.ktx2$/i;
const AircraftOptions = "LiveryConfig.cfg"; // iniBuilds: options of the aircraft per livery

const baseName = (path) => path.substring(path.lastIndexOf("/") + 1);
const folderOf = (path) => path.substring(0, path.lastIndexOf("/"));
const backslashes = (path) => path.replaceAll("/", "\\");

/** Text as part of a package name: lower case letters and digits, separated by single dashes. */
const packageNamePart = (text) =>
    text
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");

/** Text as a folder name without spaces and special characters. */
const folderName = (text) =>
    text
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^A-Za-z0-9-]+/g, "_")
        .replace(/^_+|_+$/g, "");

/**
 * <company>-<aircraft>-<airline code>-<registration>, short because the simulator's paths are
 * limited; without a registration the livery's name tells it apart. The company part takes letters
 * and digits only.
 */
function suggestPackageName({ creator, name, icao, registration }, { simObject }) {
    const company = packageNamePart(creator).replaceAll("-", "").substring(0, 25);
    const livery = packageNamePart(registration) || packageNamePart(name);
    return [company, packageNamePart(baseName(simObject)), packageNamePart(icao), livery]
        .filter((part) => part !== "")
        .join("-");
}

/** The livery's folder in the package. */
const liveryFolder = ({ creator, name }, { simObject }) =>
    `${simObject}/liveries/${folderName(creator).toLowerCase()}/${folderName(name)}`;

const configFolder = ({ creator, name }) => folderName(`${creator}_${name}`);

/**
 * What a new livery can be made from.
 * @param {object} options
 * @param {object} options.preset the loaded preset, see findPresets
 * @param {object[]} options.items its entries, see flattenTree
 * @param {object[]} options.liveries all liveries of the aircraft, see findLiveries
 * @param {object} [options.base] the one that is shown
 * @param {Map<string, {items: Set<string>}>} options.usage textures the preset uses, see
 *   presetTextures
 */
async function readLiverySource({ preset, items, liveries, base, usage }) {
    const { files, simObject } = preset;
    const manifest = await files
        .text("manifest.json")
        .then(JSON.parse)
        .catch(() => ({})); // an SDK project's PackageSources has none
    const baseCfg = base === undefined ? "" : await files.text(`${base.folder}/livery.cfg`);
    const baseFiles = base === undefined ? [] : files.list(base.folder);

    // Tags of the preset, those that liveries are selected by first
    const selecting = new Set(
        liveries.flatMap((livery) => livery.requiredTags).map((tag) => tag.toLowerCase())
    );
    const byLowerCase = new Map(
        items.flatMap((item) => item.tags ?? []).map((tag) => [tag.toLowerCase(), tag])
    );
    const tags = [...byLowerCase].map(([key, name]) => ({ name, selecting: selecting.has(key) }));
    tags.sort((a, b) => b.selecting - a.selecting || a.name.localeCompare(b.name));

    // One entry per target: a livery's texture replaces all textures of that name.
    const isLivery = (path) =>
        path.toLowerCase().startsWith(`${simObject}/liveries/`.toLowerCase());
    const aircraftNames = new Set(
        files
            .list()
            .filter((path) => CompiledTexture.test(path) && !isLivery(path))
            .map((path) => baseName(path).toLowerCase())
    );
    const modelOf = new Map(items.map((item) => [item.id, item.model]));
    const textures = new Map();
    // of a base livery that isn't built yet: X.png instead of X.PNG.KTX2
    const isSource = (path) =>
        base !== undefined &&
        path.startsWith(`${base.folder}/`) &&
        SourceTexture.test(path.substring(base.folder.length + 1)) &&
        !files.has(`${path}.ktx2`);
    for (const path of [
        ...baseFiles.filter((path) => CompiledTexture.test(path) || isSource(path)),
        ...usage.keys()
    ]) {
        const fromBase = base !== undefined && path.startsWith(`${base.folder}/`);
        const name = baseName(path).replace(CompiledTexture, "");
        // a base livery's texture.<tag> folders are kept
        const target = fromBase
            ? path.substring(base.folder.length + 1)
            : `texture/${baseName(path)}`;
        const key = target.replace(CompiledTexture, "").toLowerCase();
        const known = textures.get(key);
        if (known !== undefined) {
            known.count += known.path === path ? 0 : 1;
            continue;
        }
        const models = new Set([...(usage.get(path)?.items ?? [])].map((id) => modelOf.get(id)));
        textures.set(key, {
            path,
            name,
            target: target.replace(CompiledTexture, ""),
            group: fromBase ? "Base livery" : models.has("exterior") ? "Exterior" : "Interior",
            // nothing else in the package has it, e.g. the logo of a decal model
            needed: fromBase && !aircraftNames.has(`${name}.ktx2`.toLowerCase()),
            isSource: isSource(path),
            count: 1
        });
    }
    const groups = ["Base livery", "Exterior", "Interior"];
    const sorted = [...textures.values()].sort(
        (a, b) =>
            groups.indexOf(a.group) - groups.indexOf(b.group) ||
            a.name.localeCompare(b.name, undefined, { numeric: true })
    );

    const airline = /^\s*param\.\d+\s*=\s*"?\s*airline\s*,\s*([^"\r\n]+)/im
        .exec(baseCfg)?.[1]
        .trim();
    const options =
        airline === undefined ? undefined : files.resolve(`Config/${airline}/${AircraftOptions}`);
    return {
        files,
        simObject,
        base,
        baseCfg,
        baseFiles,
        liveries,
        tags,
        requiredTags: (base ?? liveries.find((livery) => livery.available))?.requiredTags ?? [],
        textures: sorted,
        manufacturer: manifest.manufacturer ?? "",
        orderHint:
            manifest.package_order_hint === "SIMOBJECTS"
                ? "SIMOBJECTS_PATCH"
                : "CUSTOM_SIMOBJECTS_PATCH",
        // the options the new livery inherits, or whether the aircraft takes such a file at all
        aircraftOptions: options,
        takesAircraftOptions: options !== undefined || /inibuilds/i.test(manifest.creator ?? "")
    };
}

/**
 * The dialog's fields for a new livery.
 * @param {object} source see readLiverySource
 * @param {string} creator
 * @param {object} [previous] a form whose text is kept
 */
function newLiveryForm(source, creator, previous) {
    const text = {
        creator,
        name: "",
        version: "1.0.0",
        airline: "",
        icao: "",
        callsign: "",
        registration: "",
        parkingCodes: ""
    };
    for (const key of Object.keys(previous === undefined ? {} : text)) {
        text[key] = previous[key];
    }
    return {
        ...text,
        packageName: undefined, // undefined: suggestPackageName
        requiredTags: [...source.requiredTags],
        textures: source.textures
            .filter(({ group }) => group === "Base livery")
            .map(({ path }) => path),
        decals: true, // include those of the Decal Livery tab, if there are any
        aircraftOptions: undefined // { name, text } of a chosen LiveryConfig.cfg
    };
}

/** @returns {{errors: string[], warnings: string[]}} errors: nothing can be created */
function checkLiveryForm(form, source) {
    const errors = [];
    const warnings = [];
    const packageName = form.packageName ?? suggestPackageName(form, source);
    if (folderName(form.creator) === "") {
        errors.push("Enter a creator.");
    } else if (form.creator.length > 28) {
        errors.push("The creator can have 28 characters at most.");
    }
    if (folderName(form.name) === "") {
        errors.push("Enter a livery name.");
    } else if (form.name.length > 50) {
        errors.push("The livery name can have 50 characters at most.");
    }
    if (errors.length > 0) {
        return { errors, warnings };
    }
    if (!/^[a-z0-9]{1,25}(-[a-z0-9]+)+$/.test(packageName) || packageName.length > 128) {
        errors.push(
            "The package name needs the form company-name: lower case letters, digits and dashes."
        );
    }
    if (!/^\d+\.\d+\.\d+$/.test(form.version)) {
        errors.push("The version needs the form 1.0.0.");
    }
    if (Object.values(form).some((value) => typeof value === "string" && value.includes('"'))) {
        errors.push("The fields can't contain quotation marks (\").");
    }
    if (form.icao !== "" && !/^[A-Z]{3}$/.test(form.icao)) {
        errors.push("The ICAO airline code has three letters, e.g. DLH.");
    }
    const folder = liveryFolder(form, source).toLowerCase();
    if (source.liveries.some((livery) => livery.folder.toLowerCase() === folder)) {
        errors.push(
            "The aircraft already has a livery with this creator and name, which would be replaced."
        );
    } else if (
        source.liveries.some(({ title }) => title.toLowerCase() === form.name.trim().toLowerCase())
    ) {
        warnings.push("The aircraft already has a livery with this name.");
    }
    if (form.requiredTags.length === 0 && source.tags.some(({ selecting }) => selecting)) {
        warnings.push(
            "Without required tags the livery is offered for every variant of the aircraft."
        );
    }
    const selected = new Set(form.textures);
    const missing = source.textures.filter(({ path, needed }) => needed && !selected.has(path));
    if (missing.length > 0) {
        warnings.push(
            `The base livery's models may need textures the aircraft doesn't have: ${missing.map(({ name }) => name).join(", ")}.`
        );
    }
    const longest = Math.max(
        ...[...selectedImages(form, source).values()].map((path) => path.length),
        0
    );
    if (longest > 180) {
        warnings.push(
            `Paths of up to ${longest} characters: extract the .zip into a short folder like C:\\MSFS.`
        );
    }
    return { errors, warnings };
}

/**
 * The selected textures and the source images they become. A texture keeps its type: the models
 * use X.TIF.KTX2 by that name.
 * @returns {Map<string, string>} path of the .ktx2 -> path in the project
 */
function selectedImages(form, source) {
    const root = `PackageSources/${liveryFolder(form, source)}`;
    const selected = new Set(form.textures);
    return new Map(
        source.textures
            .filter(({ path }) => selected.has(path))
            .map(({ path, target, isSource }) => {
                if (isSource) {
                    return [path, `${root}/${target}`]; // copied
                }
                const tiff = /\.tiff?$/i.exec(target);
                const extension = tiff ? tiff[0].toLowerCase() : ".png";
                return [
                    path,
                    `${root}/${target.replace(/\.(png|tiff?|tga|dds|jpe?g|bmp|psd)$/i, "")}${extension}`
                ];
            })
    );
}

/** Selected textures whose type can't be written, so that they get another name. */
const renamedTextures = (form, source) =>
    source.textures
        .filter(
            ({ path, name, isSource }) =>
                form.textures.includes(path) && !isSource && !/\.(png|tiff?)$/i.test(name)
        )
        .map(({ name }) => name);

/**
 * Changes values of a .cfg file and keeps everything else as it is.
 * @param {string} text
 * @param {string} section name for a new section; an existing one is found in any case
 * @param {Object<string, string | undefined>} values undefined removes the key
 */
function editCfg(text, section, values) {
    const lines = text
        .replace(/^\ufeff/, "")
        .trimEnd()
        .split(/\r?\n/);
    const isHeader = (line) => /^\s*\[.+\]/.test(line);
    let start = lines.findIndex(
        (line) => /^\s*\[(.+)\]/.exec(line)?.[1].trim().toLowerCase() === section.toLowerCase()
    );
    const pending = new Map(
        Object.entries(values).map(([key, value]) => [key.toLowerCase(), { key, value }])
    );
    const format = ({ key, value }) => `${key} = ${value}`;
    if (start < 0) {
        const added = [...pending.values()].filter(({ value }) => value !== undefined).map(format);
        if (added.length === 0) {
            return lines.join("\r\n") + "\r\n";
        }
        const before = lines.join("") === "" ? [] : [...lines, ""];
        return [...before, `[${section}]`, ...added, ""].join("\r\n");
    }
    start++;
    let end = lines.findIndex((line, index) => index >= start && isHeader(line));
    end = end < 0 ? lines.length : end;
    const body = [];
    for (const line of lines.slice(start, end)) {
        const key = /^\s*([^=;]+?)\s*=/.exec(line)?.[1].toLowerCase();
        if (key === undefined || !pending.has(key)) {
            body.push(line);
        } else if (pending.get(key).value !== undefined && !pending.get(key).written) {
            body.push(format(pending.get(key)));
            pending.get(key).written = true;
        }
    }
    let last = body.length;
    while (last > 0 && body[last - 1].trim() === "") {
        last--;
    }
    body.splice(
        last,
        0,
        ...[...pending.values()]
            .filter(({ value, written }) => value !== undefined && !written)
            .map(format)
    );
    return [...lines.slice(0, start), ...body, ...lines.slice(end), ""].join("\r\n");
}

/** The new livery.cfg: the base livery's with the values of the form. */
function liveryCfg(form, source, hasOptions) {
    const quoted = (value) => (value.trim() === "" ? undefined : `"${value.trim()}"`);
    let text = source.baseCfg;
    text = editCfg(text, "Version", { major: "1", minor: "0" });
    text = editCfg(text, "General", { name: quoted(form.name) });
    text = editCfg(text, "Selection", { required_tags: quoted(form.requiredTags.join(",")) });

    const cfg = parseCfg(text);
    const sections = [...cfg.keys()];
    const fltsim = sections.find((name) => /^fltsim(\.\d+)?$/.test(name));
    // Fenix writes the identity of a livery it distributes; a copy must not have it.
    const identity = [...(cfg.get(fltsim)?.keys() ?? [])].filter((key) =>
        /^fnx_(livery_id|version_)/.test(key)
    );
    text = editCfg(text, fltsim ?? "FLTSIM.0", {
        ...Object.fromEntries(identity.map((key) => [key, undefined])),
        atc_id: quoted(form.registration),
        atc_airline: quoted(form.callsign),
        icao_airline: quoted(form.icao),
        atc_parking_codes: quoted(form.parkingCodes)
    });

    // iniBuilds: param.N = "airline,<folder of LiveryConfig.cfg>"
    if (hasOptions) {
        const params = [...(cfg.get("panel_dynamicparameters") ?? new Map())];
        const numbers = params.map(([key]) => Number(/^param\.(\d+)$/.exec(key)?.[1] ?? -1));
        const key =
            params.find(([, value]) => /^\s*airline\s*,/i.test(value))?.[0] ??
            `param.${Math.max(-1, ...numbers) + 1}`;
        text = editCfg(text, "Panel_DynamicParameters", {
            [key]: `"airline,${configFolder(form)}"`
        });
    }
    return text;
}

/** A base livery's texture.cfg: its fallbacks are relative to the livery's folder. */
function movedTextureCfg(text, from, to) {
    return text.replace(/^(\s*fallback\.\d+\s*=\s*)([^;\r\n]+)/gim, (line, key, value) => {
        const target = normalizePath(`${from}/${value.trim().replace(/^"|"$/g, "")}`).split("/");
        const own = to.split("/");
        let shared = 0;
        while (
            shared < target.length &&
            shared < own.length &&
            target[shared].toLowerCase() === own[shared].toLowerCase()
        ) {
            shared++;
        }
        return key + [...own.slice(shared).map(() => ".."), ...target.slice(shared)].join("\\");
    });
}

const escapeXml = (text) =>
    text.replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]);

function assetGroup(name, type, assetDir, outputDir) {
    return [
        `\t\t<AssetGroup Name="${escapeXml(name)}">`,
        `\t\t\t<Type Version="0">${type}</Type>`,
        "\t\t\t<Flags>",
        "\t\t\t\t<FSXCompatibility>false</FSXCompatibility>",
        "\t\t\t</Flags>",
        `\t\t\t<AssetDir>${escapeXml(backslashes(assetDir))}\\</AssetDir>`,
        `\t\t\t<OutputDir>${escapeXml(backslashes(outputDir))}\\</OutputDir>`,
        "\t\t</AssetGroup>"
    ];
}

/**
 * All files of the project except the textures (see selectedImages).
 * @param {object} form
 * @param {object} source see readLiverySource
 * @param {Map<string, Blob | string>} [additions] files for the livery's folder, which replace
 *   those of the base livery (see buildDecalModels)
 * @returns {Promise<Map<string, Blob | string>>} path -> content
 */
async function liveryProjectFiles(form, source, additions = new Map()) {
    const { files, simObject, base } = source;
    const packageName = form.packageName ?? suggestPackageName(form, source);
    const folder = liveryFolder(form, source);
    const root = `PackageSources/${folder}`;
    const result = new Map();

    let options = form.aircraftOptions?.text;
    if (options === undefined && source.aircraftOptions !== undefined) {
        options = await files.text(source.aircraftOptions);
    }

    const groups = [
        assetGroup(packageName, "ModularSimObject", `PackageSources/${simObject}`, simObject)
    ];
    if (options !== undefined) {
        groups.push(assetGroup("LiveryConfig", "Copy", "PackageSources/Config", "Config"));
        result.set(`PackageSources/Config/${configFolder(form)}/${AircraftOptions}`, options);
    }
    result.set(
        `${packageName}.xml`,
        [
            '<?xml version="1.0" encoding="utf-8"?>',
            `<Project Version="2" Name="${packageName}" FolderName="Packages" MetadataFolderName="PackagesMetadata">`,
            "\t<OutputDirectory>.</OutputDirectory>",
            "\t<TemporaryOutputDirectory>_PackageInt</TemporaryOutputDirectory>",
            "\t<Packages>",
            `\t\t<Package>PackageDefinitions\\${packageName}.xml</Package>`,
            "\t</Packages>",
            "\t<PublishingGroups/>",
            "</Project>",
            ""
        ].join("\r\n")
    );
    const [airline, name] = [form.airline.trim(), form.name.trim()];
    const title = name.toLowerCase().includes(airline.toLowerCase())
        ? name
        : `${airline} - ${name}`;
    result.set(
        `PackageDefinitions/${packageName}.xml`,
        [
            '<?xml version="1.0" encoding="utf-8"?>',
            `<AssetPackage Version="${form.version}">`,
            "\t<ItemSettings>",
            "\t\t<ContentType>LIVERY</ContentType>",
            `\t\t<Title>${escapeXml(title)}</Title>`,
            `\t\t<Manufacturer>${escapeXml(source.manufacturer)}</Manufacturer>`,
            `\t\t<Creator>${escapeXml(form.creator.trim())}</Creator>`,
            "\t</ItemSettings>",
            "\t<Flags>",
            "\t\t<VisibleInStore>false</VisibleInStore>",
            "\t\t<CanBeReferenced>false</CanBeReferenced>",
            "\t</Flags>",
            `\t<PackageOrderHint>${source.orderHint}</PackageOrderHint>`,
            "\t<AssetGroups>",
            ...groups.flat(),
            "\t</AssetGroups>",
            "</AssetPackage>",
            ""
        ].join("\r\n")
    );
    result.set(`${root}/livery.cfg`, liveryCfg(form, source, options !== undefined));

    // The base livery's models, panels and texture fallbacks
    const replaced = new Set([...additions.keys()].map((path) => path.toLowerCase()));
    for (const path of source.baseFiles) {
        const relative = path.substring(base.folder.length + 1);
        if (replaced.has(relative.toLowerCase())) {
            continue;
        }
        if (/^texture[^/]*\/texture\.cfg$/i.test(relative)) {
            const text = await files.text(path);
            result.set(
                `${root}/${relative}`,
                movedTextureCfg(text, folderOf(path), folderOf(`${folder}/${relative}`))
            );
        } else if (/^(model|panel)[^/]*\//i.test(relative)) {
            result.set(`${root}/${relative}`, await (await files.read(path)).blob());
        }
    }
    additions.forEach((content, path) => result.set(`${root}/${path}`, content));
    return result;
}

export {
    checkLiveryForm,
    editCfg,
    liveryFolder,
    liveryProjectFiles,
    movedTextureCfg,
    newLiveryForm,
    readLiverySource,
    renamedTextures,
    selectedImages,
    suggestPackageName
};
