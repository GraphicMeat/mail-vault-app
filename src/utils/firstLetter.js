export const firstLetter = (text, fallback = '?') => ([...(text || '').trim()][0] || fallback).toUpperCase();
