import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import LoginPage from './LoginPage';
import * as api from '../api';

vi.mock('../api');

describe('LoginPage (Trusted Gateway)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    document.cookie = 'tr_username=; Max-Age=0; path=/';
  });

  it('renders loading state initially while checking auth status', () => {
    vi.mocked(api.getAuthStatus).mockImplementation(() => new Promise(() => {}));
    render(<LoginPage onAuthenticated={() => {}} />);
    expect(screen.queryByText(/Welcome back/i)).not.toBeInTheDocument();
  });

  it('renders personalized Welcome back greeting and texts magic link + verifies 6-digit passcode', async () => {
    vi.mocked(api.getAuthStatus).mockResolvedValue({ configured: true });
    vi.mocked(api.getAuthProviders).mockResolvedValue({
      password: { configured: true },
      passkey: { enabled: false, has_passkeys: false, count: 0 },
      gateway: {
        enabled: true,
        sms: true,
        telegram: true,
        present_home_path: '/remote/?present=1',
        masked_phone: '+13•••0199',
        masked_telegram: 'tg•••7766',
        known_user: {
          username: 'greg',
          display_name: 'Greg',
          present_user: true,
        },
      },
    });
    vi.mocked(api.sendGatewayLink).mockResolvedValue({
      ok: true,
      challengeId: 'chg-gw-1',
      channel: 'sms',
      username: 'greg',
      displayName: 'Greg',
      maskedDestination: '+13•••0199',
      expiresInSeconds: 600,
    });
    vi.mocked(api.verifyGatewayCode).mockResolvedValue({
      ok: true,
      user: 'greg',
      displayName: 'Greg',
      nextPath: '/',
    });

    const onAuth = vi.fn();
    render(<LoginPage onAuthenticated={onAuth} />);

    await waitFor(() => {
      expect(screen.getByText(/Welcome back, Greg/i)).toBeInTheDocument();
    });

    expect(screen.queryByText(/Sign in with Google/i)).not.toBeInTheDocument();

    const textBtn = screen.getByRole('button', { name: /Text sign-in link/i });
    await userEvent.click(textBtn);

    await waitFor(() => {
      expect(api.sendGatewayLink).toHaveBeenCalledWith(
        expect.objectContaining({ username: 'greg', channel: 'auto', appName: 'Present' }),
      );
      expect(screen.getByText(/Check your phone/i)).toBeInTheDocument();
    });

    const codeInput = await screen.findByLabelText(/6-Digit Passcode/i);
    await userEvent.type(codeInput, '654321');
    await userEvent.click(screen.getByRole('button', { name: /Verify Passcode & Continue/i }));

    await waitFor(() => {
      expect(api.verifyGatewayCode).toHaveBeenCalledWith({
        challengeId: 'chg-gw-1',
        code: '654321',
      });
      expect(onAuth).toHaveBeenCalledTimes(1);
    });
  });

  it('supports Instant WireGuard Mesh Sign-In when eligible', async () => {
    vi.mocked(api.getAuthStatus).mockResolvedValue({ configured: true });
    vi.mocked(api.getAuthProviders).mockResolvedValue({
      password: { configured: true },
      passkey: { enabled: false, has_passkeys: false, count: 0 },
      mesh: { eligible: true, paused: false },
    });
    vi.mocked(api.meshLogin).mockResolvedValue({ ok: true });

    const onAuth = vi.fn();
    render(<LoginPage onAuthenticated={onAuth} />);

    const meshBtn = await screen.findByRole('button', { name: /Instant WireGuard Mesh Sign-In/i });
    await userEvent.click(meshBtn);

    await waitFor(() => {
      expect(api.meshLogin).toHaveBeenCalledTimes(1);
      expect(onAuth).toHaveBeenCalledTimes(1);
    });
  });

  it('supports new username registration with SMS magic link', async () => {
    vi.mocked(api.getAuthStatus).mockResolvedValue({ configured: true });
    vi.mocked(api.getAuthProviders).mockResolvedValue({
      password: { configured: true },
      passkey: { enabled: false, has_passkeys: false, count: 0 },
      gateway: {
        enabled: true,
        sms: true,
        telegram: false,
        masked_phone: null,
        masked_telegram: null,
        known_user: null,
      },
    });
    vi.mocked(api.registerGatewayUsername).mockResolvedValue({
      ok: true,
      challengeId: 'chg-reg-1',
      channel: 'sms',
      maskedDestination: '+13•••0144',
    });

    render(<LoginPage onAuthenticated={() => {}} />);

    await userEvent.click(await screen.findByRole('button', { name: /Register new username/i }));
    await userEvent.type(screen.getByLabelText(/New Username/i), 'hunter_g');
    await userEvent.type(screen.getByLabelText(/First \/ Display Name/i), 'Hunter');
    await userEvent.type(screen.getByLabelText(/Mobile Phone/i), '+13035550144');
    await userEvent.click(screen.getByRole('button', { name: /Register & Text Magic Link/i }));

    await waitFor(() => {
      expect(api.registerGatewayUsername).toHaveBeenCalledWith(
        expect.objectContaining({
          username: 'hunter_g',
          displayName: 'Hunter',
          phone: '+13035550144',
        }),
      );
      expect(screen.getByText(/Check your phone/i)).toBeInTheDocument();
    });
  });
});
