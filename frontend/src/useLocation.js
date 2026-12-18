import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createLocationController,
  GEOLOCATION_OPTIONS,
} from './location.js';

/**
 * React hook for explicit-consent geolocation tracking and one-shot location fix.
 * - Never starts geolocation automatically on mount.
 * - Pairs every watchPosition with clearWatch on stop, completion, permission denial, or unmount.
 * - Keeps coordinates strictly in transient React state (never persists or transmits raw GPS).
 */
export function useLocation({ geolocation, options = GEOLOCATION_OPTIONS } = {}) {
  const [position, setPosition] = useState(null);
  const [tracking, setTracking] = useState(false);
  const [locatingStart, setLocatingStart] = useState(false);
  const [error, setError] = useState(null);
  const [locationNonce, setLocationNonce] = useState(0);

  const positionRef = useRef(position);
  positionRef.current = position;
  const trackingRef = useRef(tracking);
  trackingRef.current = tracking;
  const controllerRef = useRef(null);

  useEffect(() => {
    const geo =
      geolocation !== undefined
        ? geolocation
        : typeof navigator !== 'undefined'
          ? navigator.geolocation
          : null;

    const controller = createLocationController({
      geolocation: geo,
      options,
      onUpdate: (nextPosition) => {
        setPosition(nextPosition);
        setError(null);
        setLocationNonce((n) => n + 1);
      },
      onError: (err) => {
        setError(err);
        if (err?.code === 'permission_denied' || err?.code === 'unsupported') {
          setTracking(false);
          setPosition(null);
        }
      },
    });
    controllerRef.current = controller;

    return () => {
      controller.dispose();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, [geolocation, options]);

  const startTracking = useCallback(() => {
    const controller = controllerRef.current;
    if (!controller) return false;
    setError(null);
    const started = controller.startTracking();
    setTracking(started);
    return started;
  }, []);

  const stopTracking = useCallback(() => {
    controllerRef.current?.stopTracking();
    setTracking(false);
    setPosition(null);
  }, []);

  const toggleTracking = useCallback(() => {
    if (trackingRef.current) {
      stopTracking();
      return false;
    }
    return startTracking();
  }, [startTracking, stopTracking]);

  /**
   * One-shot location lookup for "내 위치 출발".
   * Reuses the live tracking fix if continuous tracking already has one;
   * otherwise runs a single watchPosition + immediate clearWatch without enabling tracking.
   */
  const requestStartPosition = useCallback(async () => {
    if (trackingRef.current && positionRef.current) {
      setError(null);
      return { ok: true, cancelled: false, position: positionRef.current };
    }
    const controller = controllerRef.current;
    if (!controller) {
      return { ok: false, cancelled: true, error: { code: 'disposed', message: '' } };
    }
    setLocatingStart(true);
    setError(null);
    try {
      const result = await controller.requestSingleFix();
      if (!result.ok && !result.cancelled && result.error) {
        setError(result.error);
      }
      return result;
    } finally {
      setLocatingStart(false);
    }
  }, []);

  const clearError = useCallback(() => setError(null), []);

  return {
    position,
    tracking,
    locatingStart,
    error,
    locationNonce,
    startTracking,
    stopTracking,
    toggleTracking,
    requestStartPosition,
    clearError,
  };
}

export * from './location.js';
