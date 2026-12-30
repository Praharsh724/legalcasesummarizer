import type * as React from 'react';

export interface JellyRadioItemOption {
  label: string;
  value: string;
  disabled?: boolean;
}

export interface JellyRadioProps {
  items: Array<string | number | JellyRadioItemOption>;
  value?: string | number;
  defaultValue?: string | number;
  onChange?: (value: string, index: number) => void;
  chipColor?: string;
  activeColor?: string;
  textColor?: string;
  activeTextColor?: string;
  size?: 'sm' | 'md' | 'lg';
  gap?: number;
  radius?: number;
  swell?: number;
  barge?: number;
  shrink?: number;
  jelly?: number;
  bounce?: number;
  stagger?: number;
  stiffness?: number;
  disabled?: boolean;
  ariaLabel?: string;
  className?: string;
  dir?: 'ltr' | 'rtl';
}

export const JellyRadio: React.FC<JellyRadioProps>;
export default JellyRadio;
