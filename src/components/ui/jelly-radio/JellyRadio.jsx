'use client';

import React, {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  animate,
  motion,
  motionValue,
  useReducedMotion,
  useTransform,
} from 'motion/react';
import './JellyRadio.css';

function normalizeItem(item, index) {
  if (typeof item === 'string' || typeof item === 'number') {
    const str = String(item);
    return { label: str, value: str, disabled: false, index };
  }
  return {
    label: String(item?.label ?? item?.value ?? index),
    value: String(item?.value ?? item?.label ?? index),
    disabled: Boolean(item?.disabled),
    index,
  };
}

export function JellyRadio({
  items = [],
  value: controlledValue,
  defaultValue,
  onChange,
  chipColor = '#087C72',
  activeColor = '#FFFFFF',
  textColor = '#FFFFFF',
  activeTextColor = '#111B32',
  size = 'md',
  gap = 8,
  radius = 18,
  swell = 0.2,
  barge = 6,
  shrink = 0.05,
  jelly = 1,
  bounce = 0.25,
  stagger = 22,
  stiffness = 580,
  disabled = false,
  ariaLabel = 'Options',
  className = '',
  dir,
}) {
  const groupId = useId();
  const shouldReduceMotion = useReducedMotion();
  const normalizedItems = useMemo(
    () => items.map((item, idx) => normalizeItem(item, idx)),
    [items]
  );

  const firstEnabled = useMemo(
    () => normalizedItems.find((i) => !i.disabled)?.value ?? '',
    [normalizedItems]
  );

  const [internalValue, setInternalValue] = useState(
    defaultValue !== undefined ? String(defaultValue) : firstEnabled
  );

  const isControlled = controlledValue !== undefined;
  const activeValue = isControlled ? String(controlledValue) : internalValue;
  const activeIndex = useMemo(
    () => normalizedItems.findIndex((i) => i.value === activeValue),
    [normalizedItems, activeValue]
  );

  const containerRef = useRef(null);
  const chipRefs = useRef([]);
  const [pillRect, setPillRect] = useState({ left: 0, width: 0, height: 0, ready: false });

  // Motion values for jelly physics
  const pillX = useRef(motionValue(0)).current;
  const pillW = useRef(motionValue(0)).current;
  const jellyPulse = useRef(motionValue(0)).current;

  const scaleX = useTransform(jellyPulse, (p) => 1 + p * swell * jelly);
  const scaleY = useTransform(jellyPulse, (p) => 1 - p * shrink * jelly);

  const measureAndMove = useCallback(
    (immediate = false) => {
      const container = containerRef.current;
      const targetChip = chipRefs.current[activeIndex];
      if (!container || !targetChip) {
        setPillRect((prev) => ({ ...prev, ready: false }));
        return;
      }

      const left = targetChip.offsetLeft;
      const width = targetChip.offsetWidth;
      const height = targetChip.offsetHeight;

      setPillRect({ left, width, height, ready: true });

      if (immediate || shouldReduceMotion) {
        pillX.set(left);
        pillW.set(width);
        jellyPulse.set(0);
        return;
      }

      const damping = Math.max(12, Math.round(32 * (1 - Math.min(0.85, bounce))));
      animate(pillX, left, {
        type: 'spring',
        stiffness,
        damping,
        mass: 0.9,
      });
      animate(pillW, width, {
        type: 'spring',
        stiffness,
        damping,
        mass: 0.9,
      });

      jellyPulse.set(0);
      animate(jellyPulse, [0, 1, -0.35 * jelly, 0], {
        duration: Math.max(0.24, 0.38 - stagger * 0.002),
        ease: 'easeOut',
      });
    },
    [activeIndex, bounce, jelly, jellyPulse, pillW, pillX, shouldReduceMotion, stagger, stiffness]
  );

  useEffect(() => {
    measureAndMove(!pillRect.ready);
  }, [activeIndex, normalizedItems.length, measureAndMove, pillRect.ready]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      measureAndMove(true);
    });
    observer.observe(container);
    chipRefs.current.forEach((el) => {
      if (el) observer.observe(el);
    });
    return () => observer.disconnect();
  }, [measureAndMove, normalizedItems.length]);

  const selectIndex = useCallback(
    (idx) => {
      if (disabled) return;
      const item = normalizedItems[idx];
      if (!item || item.disabled) return;
      if (!isControlled) {
        setInternalValue(item.value);
      }
      onChange?.(item.value, idx);
    },
    [disabled, isControlled, normalizedItems, onChange]
  );

  const moveFocusAndSelect = useCallback(
    (startIdx, step) => {
      if (normalizedItems.length === 0) return;
      let idx = startIdx;
      for (let i = 0; i < normalizedItems.length; i += 1) {
        idx = (idx + step + normalizedItems.length) % normalizedItems.length;
        if (!normalizedItems[idx].disabled) {
          chipRefs.current[idx]?.focus();
          selectIndex(idx);
          return;
        }
      }
    },
    [normalizedItems, selectIndex]
  );

  const handleKeyDown = (e, idx) => {
    if (disabled) return;
    const isRtl =
      dir === 'rtl' ||
      (containerRef.current &&
        typeof window !== 'undefined' &&
        window.getComputedStyle(containerRef.current).direction === 'rtl');

    switch (e.key) {
      case 'ArrowRight':
        e.preventDefault();
        moveFocusAndSelect(idx, isRtl ? -1 : 1);
        break;
      case 'ArrowLeft':
        e.preventDefault();
        moveFocusAndSelect(idx, isRtl ? 1 : -1);
        break;
      case 'ArrowDown':
        e.preventDefault();
        moveFocusAndSelect(idx, 1);
        break;
      case 'ArrowUp':
        e.preventDefault();
        moveFocusAndSelect(idx, -1);
        break;
      case 'Home': {
        e.preventDefault();
        const firstIdx = normalizedItems.findIndex((i) => !i.disabled);
        if (firstIdx >= 0) {
          chipRefs.current[firstIdx]?.focus();
          selectIndex(firstIdx);
        }
        break;
      }
      case 'End': {
        e.preventDefault();
        for (let i = normalizedItems.length - 1; i >= 0; i -= 1) {
          if (!normalizedItems[i].disabled) {
            chipRefs.current[i]?.focus();
            selectIndex(i);
            break;
          }
        }
        break;
      }
      default:
        break;
    }
  };

  return (
    <div className={`jelly-radio-scroll ${className}`}>
      <div
        ref={containerRef}
        role="radiogroup"
        aria-label={ariaLabel}
        aria-disabled={disabled || undefined}
        dir={dir}
        className={`jelly-radio jelly-radio--${size} ${disabled ? 'jelly-radio--disabled' : ''}`}
        style={{
          '--jr-chip-bg': chipColor,
          '--jr-active-bg': activeColor,
          '--jr-text': textColor,
          '--jr-active-text': activeTextColor,
          '--jr-gap': `${gap}px`,
          '--jr-radius': `${radius}px`,
        }}
      >
        {pillRect.ready && (
          <motion.span
            aria-hidden="true"
            className="jelly-radio__pill"
            style={{
              x: pillX,
              width: pillW,
              height: pillRect.height,
              scaleX: shouldReduceMotion ? 1 : scaleX,
              scaleY: shouldReduceMotion ? 1 : scaleY,
            }}
          />
        )}

        {normalizedItems.map((item, idx) => {
          const isSelected = idx === activeIndex;
          const isItemDisabled = disabled || item.disabled;
          const distance = activeIndex >= 0 ? idx - activeIndex : 0;
          const bargeOffset =
            shouldReduceMotion || activeIndex < 0 || isSelected
              ? 0
              : Math.sign(distance) * Math.max(0, barge / Math.max(1, Math.abs(distance)));

          return (
            <motion.button
              key={`${groupId}-${item.value}`}
              ref={(el) => {
                chipRefs.current[idx] = el;
              }}
              type="button"
              role="radio"
              aria-checked={isSelected}
              aria-disabled={isItemDisabled || undefined}
              disabled={isItemDisabled}
              tabIndex={isSelected || (activeIndex === -1 && idx === 0) ? 0 : -1}
              onClick={() => selectIndex(idx)}
              onKeyDown={(e) => handleKeyDown(e, idx)}
              animate={
                shouldReduceMotion
                  ? undefined
                  : {
                      x: bargeOffset,
                      scale: isSelected ? 1 : 1 - shrink * 0.35,
                    }
              }
              transition={
                shouldReduceMotion
                  ? { duration: 0 }
                  : {
                      type: 'spring',
                      stiffness,
                      damping: 26,
                      delay: Math.abs(distance) * (stagger / 1000),
                    }
              }
              className={`jelly-radio__chip ${
                isSelected ? 'jelly-radio__chip--active' : ''
              } ${isItemDisabled ? 'jelly-radio__chip--disabled' : ''}`}
            >
              <span className="jelly-radio__label">{item.label}</span>
            </motion.button>
          );
        })}
      </div>
    </div>
  );
}

export default JellyRadio;
