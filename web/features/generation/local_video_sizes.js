const resolutions = [['480p', 480], ['720p', 720], ['1080p', 1080], ['2K', 1440]];
export function localVideoResolutionPresets(schema, ratio) {
    const { width, height } = schema.properties ?? {};
    if (!width || !height)
        return [];
    const shortEdge = Math.min(ratio.width, ratio.height);
    const align = (value, spec) => {
        const step = spec.step ?? 1;
        return Math.round(value / step) * step;
    };
    const fits = (value, spec) => value >= (spec.min ?? 1) && value <= (spec.max ?? Infinity);
    return resolutions.map(([label, edge]) => ({
        label,
        width: align(edge * ratio.width / shortEdge, width),
        height: align(edge * ratio.height / shortEdge, height),
    })).filter(size => fits(size.width, width) && fits(size.height, height));
}
