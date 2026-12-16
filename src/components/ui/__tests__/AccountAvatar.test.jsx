// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { AccountAvatar } from '../AccountAvatar';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

afterEach(cleanup);

describe('AccountAvatar', () => {
  it('draws the initial on the colour without a picture', () => {
    const { container } = render(<AccountAvatar color="#8b5cf6" initial="R" className="dot" />);
    const box = container.firstChild;
    expect(box.className).toBe('dot');
    expect(box.style.backgroundColor).toBe('rgb(139, 92, 246)');
    expect(box.textContent).toBe('R');
    expect(container.querySelector('img')).toBeNull();
  });

  it('draws the picture instead of the initial', () => {
    const { container } = render(<AccountAvatar color="#8b5cf6" initial="R" image={PNG} />);
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    expect(img.getAttribute('src')).toBe(PNG);
    expect(img.getAttribute('alt')).toBe('');
    expect(container.firstChild.textContent).toBe('');
  });

  it('falls back to the initial when the picture does not load, and tries a new one', () => {
    const { container, rerender } = render(<AccountAvatar color="#8b5cf6" initial="R" image={PNG} />);
    fireEvent.error(container.querySelector('img'));
    expect(container.querySelector('img')).toBeNull();
    expect(container.firstChild.textContent).toBe('R');
    rerender(<AccountAvatar color="#8b5cf6" initial="R" image="data:image/jpeg;base64,/9j/" />);
    expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/jpeg;base64,/9j/');
  });

  it('keeps extra content such as a status dot', () => {
    const { container } = render(<AccountAvatar color="#000" initial="R" image={PNG}><i data-dot /></AccountAvatar>);
    expect(container.querySelector('[data-dot]')).not.toBeNull();
  });
});
