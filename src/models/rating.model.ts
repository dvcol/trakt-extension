import type { Component } from 'vue';

export const RatingType = { Movies: 'movies', Shows: 'shows', Seasons: 'seasons', Episodes: 'episodes' } as const;
export type RatingKind = (typeof RatingType)[keyof typeof RatingType];

export const Rating = {
  Worst: 1,
  Terrible: 2,
  Bad: 3,
  Poor: 4,
  Mediocre: 5,
  Fair: 6,
  Good: 7,
  Great: 8,
  Excellent: 9,
  Perfect: 10,
} as const;

export const RatingLabel: Record<number, string> = Object.fromEntries(Object.entries(Rating).map(([key, value]) => [value, key.toLowerCase()]));

export type RatingValue = (typeof Rating)[keyof typeof Rating];
export type ScoreInput = RatingValue | 0;

/** Zero clears a rating. Only whole scores from one through ten can be submitted. */
export function isScoreInput(value: number): value is ScoreInput {
  return value === 0 || RatingLabel[value] !== undefined;
}

export type RatingProp = {
  rating?: number;
  votes?: number;
  score?: number;
  duration?: number;
  precision?: number;
  loading?: boolean;
  url?: string;
};

export type RatingItem = {
  name: string;
  rating: RatingProp;
  icon?: Component | string;
};
