import { Glass } from 'glisse';

export default function LiquidGlassEffect({ refract }: { refract: boolean }) {
  return <>
    {refract && <span aria-hidden="true" className="relay-glass-backdrop" data-glisse-backdrop="" />}
    <Glass aria-hidden="true" variant="regular" className="relay-glass-layer" data-glisse-refraction={refract ? undefined : 'off'} />
  </>;
}
