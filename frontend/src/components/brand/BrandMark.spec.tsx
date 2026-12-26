import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import BrandMark, { BrandChip, BRAND } from './BrandMark';

describe('BrandMark', () => {
  it('renders with default dark-surface vector lockup variant', () => {
    render(<BrandMark />);
    const img = screen.getByAltText(BRAND.displayName);
    expect(img).toBeInTheDocument();
    expect(img).toHaveAttribute('src', BRAND.assets.lockupDark);
  });

  it('renders light-surface vector lockup variant when surface="light"', () => {
    render(<BrandMark surface="light" />);
    const img = screen.getByAltText(BRAND.displayName);
    expect(img).toHaveAttribute('src', BRAND.assets.lockupLight);
  });

  it('renders icon variant with square dimensions', () => {
    render(<BrandMark variant="icon" height={48} />);
    const img = screen.getByAltText(BRAND.displayName);
    expect(img).toHaveAttribute('src', BRAND.assets.markDark);
    expect(img.style.width).toBe('48px');
    expect(img.style.height).toBe('48px');
  });

  it('renders badge variant using canonical mark asset', () => {
    render(<BrandMark variant="badge" />);
    const img = screen.getByAltText(BRAND.displayName);
    expect(img).toHaveAttribute('src', BRAND.assets.markDark);
  });

  it('renders mark variant', () => {
    render(<BrandMark variant="mark" />);
    const img = screen.getByAltText(BRAND.displayName);
    expect(img).toHaveAttribute('src', BRAND.assets.markDark);
  });

  it('wraps in plate div when plate=true', () => {
    render(<BrandMark plate />);
    const plate = document.querySelector('.brand-plate');
    expect(plate).toBeInTheDocument();
  });

  it('does not render plate when plate=false', () => {
    render(<BrandMark />);
    const plate = document.querySelector('.brand-plate');
    expect(plate).not.toBeInTheDocument();
  });

  it('accepts custom alt text', () => {
    render(<BrandMark alt="Custom Alt" />);
    expect(screen.getByAltText('Custom Alt')).toBeInTheDocument();
  });

  it('renders animated variant when animated=true', () => {
    render(<BrandMark animated height={44} />);
    const animatedEl = document.querySelector('.animated-brand-mark');
    expect(animatedEl).toBeInTheDocument();
  });
});

describe('BrandChip', () => {
  it('renders with default size', () => {
    render(<BrandChip />);
    const chip = document.querySelector('.brand-chip') as HTMLElement | null;
    expect(chip).toBeInTheDocument();
    expect(chip?.style.width).toBe('36px');
    expect(chip?.style.height).toBe('36px');
  });

  it('renders with custom size', () => {
    render(<BrandChip size={64} />);
    const chip = document.querySelector('.brand-chip') as HTMLElement | null;
    expect(chip?.style.width).toBe('64px');
    expect(chip?.style.height).toBe('64px');
  });
});
