function decimal(value: number) {
  const [mantissa = "", exponent = "0"] = String(value).split("e");
  const fraction = mantissa.split(".")[1]?.length ?? 0;
  return { coefficient: BigInt(mantissa.replace(".", "")), scale: fraction - Number(exponent) };
}

function scaled(value: ReturnType<typeof decimal>, scale: number) {
  return value.coefficient * 10n ** BigInt(scale - value.scale);
}

function format(value: bigint, scale: number) {
  if (scale === 0) return String(value);
  const digits = String(value < 0n ? -value : value).padStart(scale + 1, "0");
  const fraction = digits.slice(-scale).replace(/0+$/, "");
  return (value < 0n ? "-" : "") + digits.slice(0, -scale) + (fraction ? "." + fraction : "");
}

export function ruleLimit(threshold: number, tolerance: number, lower: boolean) {
  const target = decimal(threshold);
  const margin = decimal(tolerance);
  const scale = Math.max(0, target.scale, margin.scale);
  const coefficient = scaled(target, scale) + (lower ? 1n : -1n) * scaled(margin, scale);
  return {
    text: format(coefficient, scale),
    breached(value: number) {
      const sample = decimal(value);
      const precision = Math.max(scale, sample.scale);
      const difference = scaled(sample, precision) - scaled({ coefficient, scale }, precision);
      return lower ? difference > 0n : difference < 0n;
    },
  };
}
