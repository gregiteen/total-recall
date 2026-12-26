import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { BrowserRouter } from 'react-router-dom';
import OnboardingPage, { toCliAlias } from './OnboardingPage';
import * as api from '../api';

vi.mock('../api');

describe('OnboardingPage', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    window.history.replaceState({}, "", "/onboarding");
  });

  const renderWithRouter = (ui: React.ReactElement) => {
    return render(<BrowserRouter>{ui}</BrowserRouter>);
  };

  it('resumes the requested plugin after optional setup is dismissed', () => {
    window.history.replaceState({}, '', '/onboarding?plugin=wifi&brain=global');
    renderWithRouter(<OnboardingPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Set up later' }));
    expect(window.location.pathname).toBe('/memory');
    expect(new URLSearchParams(window.location.search).get('plugin')).toBe('wifi');
    expect(new URLSearchParams(window.location.search).get('brain')).toBe('global');
    expect(localStorage.getItem('tr-onboarding-complete')).toBe('1');
  });

  it('renders welcome step first with default present CLI name', () => {
    renderWithRouter(<OnboardingPage />);
    expect(screen.getByText(/Tell your tools once\./i)).toBeInTheDocument();
    const nameInput = screen.getByLabelText(/Name your assistant & CLI command/i) as HTMLInputElement;
    expect(nameInput.value).toBe('present');
    expect(screen.getByRole('button', { name: /Get started/i })).toBeInTheDocument();
  });

  it('allows naming a custom assistant & CLI command during onboarding and saves SSSS preference', async () => {
    vi.mocked(api.createMemory).mockResolvedValue({ success: true } as never);
    renderWithRouter(<OnboardingPage />);

    const nameInput = screen.getByLabelText(/Name your assistant & CLI command/i);
    fireEvent.change(nameInput, { target: { value: 'Atlas OS' } });
    expect(toCliAlias('Atlas OS')).toBe('atlas-os');
    expect(screen.getByText('atlas-os')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Get started/i }));
    await waitFor(() => {
      expect(api.createMemory).toHaveBeenCalledWith(
        expect.objectContaining({
          slug: 'assistant-identity',
          category: 'preferences',
          tags: ['onboarding', 'identity'],
        }),
        'global'
      );
    });
    expect(screen.getByText(/What should Atlas OS remember\?/i)).toBeInTheDocument();
  });

  it('saves and verifies a first memory with readback confirmation', async () => {
    vi.mocked(api.createMemory).mockResolvedValue({ success: true } as never);
    vi.mocked(api.readMemory).mockResolvedValue({
      slug: 'onboarding-1',
      content: 'Explain tradeoffs before changing an API.',
    } as never);

    renderWithRouter(<OnboardingPage />);
    fireEvent.click(screen.getByRole('button', { name: /Get started/i }));

    const input = screen.getByLabelText(/Your first memory/i);
    fireEvent.change(input, { target: { value: 'Explain tradeoffs before changing an API.' } });
    fireEvent.click(screen.getByRole('button', { name: /Save memory/i }));

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(/Saved and verified/i);
    });
    expect(api.createMemory).toHaveBeenCalledTimes(1);
    expect(api.readMemory).toHaveBeenCalledTimes(1);
  });

  it('surfaces an alert when memory readback fails to confirm', async () => {
    vi.mocked(api.createMemory).mockRejectedValue(new Error('HTTP 401: Unauthorized'));
    vi.mocked(api.readMemory).mockResolvedValue(null as never);

    renderWithRouter(<OnboardingPage />);
    fireEvent.click(screen.getByRole('button', { name: /Get started/i }));

    fireEvent.change(screen.getByLabelText(/Your first memory/i), { target: { value: 'Keep tests deterministic.' } });
    fireEvent.click(screen.getByRole('button', { name: /Save memory/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/HTTP 401: Unauthorized/i);
    });
  });

  it('renders IDE client logo buttons and connects a tool', async () => {
    vi.mocked(api.connectClient).mockResolvedValue({ success: true, message: 'Claude Code connected.' } as never);

    renderWithRouter(<OnboardingPage />);
    fireEvent.click(screen.getByRole('button', { name: /Get started/i }));
    fireEvent.click(screen.getByRole('button', { name: /Skip for now/i }));

    expect(screen.getByAltText('Claude Code logo')).toHaveAttribute('src', '/brand/clients/claude-code.svg');
    expect(screen.getByAltText('Codex logo')).toHaveAttribute('src', '/brand/clients/openai.svg');
    expect(screen.getByAltText('Cursor logo')).toHaveAttribute('src', '/brand/clients/cursor.svg');
    expect(screen.getByAltText('Gemini CLI logo')).toHaveAttribute('src', '/brand/clients/gemini.svg');

    fireEvent.click(screen.getByRole('button', { name: /Claude Code/i }));
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(/Claude Code connected/i);
    });
    expect(api.connectClient).toHaveBeenCalledWith('claude-code', window.location.origin);
  });
});
