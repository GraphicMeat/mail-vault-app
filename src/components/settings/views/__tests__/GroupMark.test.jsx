// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { GroupMark } from '../GroupMark';

afterEach(cleanup);

describe('GroupMark', () => {
  it('draws the inbox glyph without an icon', () => {
    const { container } = render(<GroupMark style="bubble" color="#14b8a6" />);
    expect(container.querySelector('svg')).toBeTruthy();
  });
  it('emoji replaces glyph in the bubble, on the group colour', () => {
    const { container } = render(<GroupMark style="bubble" color="#14b8a6" icon="🏡" />);
    expect(container.querySelector('svg')).toBeNull();
    const bubble = container.querySelector('.sidebar-group-avatar');
    expect(bubble.textContent).toBe('🏡');
    expect(bubble.style.backgroundColor).toBe('rgb(20, 184, 166)');
  });
  it('emoji replaces glyph in the trailing badge', () => {
    const { container } = render(<GroupMark style="trailing" color="#14b8a6" icon="🏡" />);
    expect(container.querySelector('.sidebar-group-avatar').textContent).toBe('🏡');
  });
  it('tinted style shows the emoji alone', () => {
    const { container } = render(<GroupMark style="tinted" color="#14b8a6" icon="🏡" />);
    expect(container.querySelector('svg')).toBeNull();
    expect(container.querySelector('.sidebar-group-avatar')).toBeNull();
    expect(container.querySelector('.sidebar-group-icon').textContent).toBe('🏡');
  });
  it('hides the emoji from screen readers', () => {
    const { container } = render(<GroupMark style="tinted" color="#14b8a6" icon="🏡" />);
    expect(container.querySelector('.sidebar-group-icon').getAttribute('aria-hidden')).toBe('true');
  });
});
