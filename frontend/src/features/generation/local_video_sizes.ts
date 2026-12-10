type DimensionSpec = { min?: number; max?: number; step?: number };
type VideoSchema = { properties?: { width?: DimensionSpec; height?: DimensionSpec } };
type Ratio = { ratio: string; width: number; height: number };

const resolutions = [['480p', 480], ['720p', 720], ['1080p', 1080], ['2K', 1440]] as const;

export function localVideoResolutionPresets(schema: VideoSchema, ratio: Ratio) {
    const { width, height } = schema.properties ?? {};
    if (!width || !height) return [];
    const shortEdge = Math.min(ratio.width, ratio.height);
    const align = (value: number, spec: DimensionSpec) => {
        const step = spec.step ?? 1;
        return Math.round(value / step) * step;
    };
    const fits = (value: number, spec: DimensionSpec) =>
        value >= (spec.min ?? 1) && value <= (spec.max ?? Infinity);
    return resolutions.map(([label, edge]) => ({
        label,
        width: align(edge * ratio.width / shortEdge, width),
        height: align(edge * ratio.height / shortEdge, height),
    })).filter(size => fits(size.width, width) && fits(size.height, height));
}
