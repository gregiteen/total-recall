import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import LoginPage from './LoginPage';
import * as api from '../api';

vi.mock('../api');

describe('LoginPage', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('renders loading state initially while checking auth status', () => {
    vi.mocked(api.getAuthStatus).mockImplementation(() => new Promise(() => {}));

    render(<LoginPage onAuthenticated={() => {}} />);

    expect(screen.queryByText(/Sign In/i)).not.toBeInTheDocument();
  });

  it('renders Welcome back with dark-surface vector lockup if already configured', async () => {
    vi.mocked(api.getAuthStatus).mockResolvedValue({ configured: true });

    render(<LoginPage onAuthenticated={() => {}} />);

    await waitFor(() => {
      expect(screen.getByText(/Welcome back/i)).toBeInTheDocument();
    });

    const logo = screen.getByAltText('Total Recall');
    expect(logo).toHaveAttribute('src', '/brand/total-recall-lockup-dark.svg');
    expect(document.querySelector('.brand-plate')).toBeInTheDocument();
    expect(screen.getByText(/Sign In/i)).toBeInTheDocument();
  });

  it('renders Setup Admin Password if not configured', async () => {
    vi.mocked(api.getAuthStatus).mockResolvedValue({ configured: false });

    render(<LoginPage onAuthenticated={() => {}} />);

    await waitFor(() => {
      expect(screen.getByText(/Setup Admin Password/i)).toBeInTheDocument();
    });

    expect(screen.getByText(/Create Password & Continue/i)).toBeInTheDocument();
  });

  it('calls login api and triggers onAuthenticated on success', async () => {
    vi.mocked(api.getAuthStatus).mockResolvedValue({ configured: true });
    vi.mocked(api.login).mockResolvedValue({ ok: true });

    const onAuth = vi.fn();
    render(<LoginPage onAuthenticated={onAuth} />);

    await waitFor(() => {
      expect(screen.getByText(/Welcome back/i)).toBeInTheDocument();
    });

    const input = screen.getByLabelText(/Password/i);
    await userEvent.type(input, 'test-password');

    const button = screen.getByText(/Sign In/i);
    await userEvent.click(button);

    await waitFor(() => {
      expect(api.login).toHaveBeenCalledWith('test-password');
      expect(onAuth).toHaveBeenCalled();
    });
  });

  it('renders the Passkey button and no Google button when a passkey is enrolled', async () => {
    vi.mocked(api.getAuthStatus).mockResolvedValue({ configured: true });
    vi.mocked(api.getAuthProviders).mockResolvedValue({
      password: { configured: true },
      passkey: { enabled: true, has_passkeys: true, count: 1 },
    });

    render(<LoginPage onAuthenticated={() => {}} />);

    await waitFor(() => {
      expect(screen.getByText(/Sign in with Passkey/i)).toBeInTheDocument();
      expect(screen.queryByText(/Sign in with Google/i)).not.toBeInTheDocument();
    });
  });

  it('supports one-click WireGuard Mesh sign-in when eligible', async () => {
    vi.mocked(api.getAuthStatus).mockResolvedValue({ configured: true });
    vi.mocked(api.getAuthProviders).mockResolvedValue({
      password: { configured: true },
      passkey: { enabled: false, has_passkeys: false, count: 0 },
      mesh: { eligible: true, paused: false },
    });
    vi.mocked(api.meshLogin).mockResolvedValue({ ok: true });

    const onAuth = vi.fn();
    render(<LoginPage onAuthenticated={onAuth} />);

    const meshBtn = await screen.findByRole('button', { name: /Continue with WireGuard Mesh/i });
    await userEvent.click(meshBtn);

    await waitFor(() => {
      expect(api.meshLogin).toHaveBeenCalledTimes(1);
      expect(onAuth).toHaveBeenCalledTimes(1);
    });
  });

  it('supports Email/SMS 6-digit code and magic link sign-in', async () => {
    vi.mocked(api.getAuthStatus).mockResolvedValue({ configured: true });
    vi.mocked(api.getAuthProviders).mockResolvedValue({
      password: { configured: true },
      passkey: { enabled: false, has_passkeys: false, count: 0 },
      passwordless: {
        enabled: true,
        email: true,
        sms: true,
        masked_email: 'g***@example.com',
        masked_phone: '***1234',
      },
    });
    vi.mocked(api.sendRecoveryCode).mockResolvedValue({
      ok: true,
      challengeId: 'chg-123',
      channel: 'sms',
      maskedDestination: '***1234',
      expiresInSeconds: 600,
    });
    vi.mocked(api.verifyRecoveryCode).mockResolvedValue({
      ok: true,
      passwordUpdated: false,
      nextPath: '/',
    });

    const onAuth = vi.fn();
    render(<LoginPage onAuthenticated={onAuth} />);

    await userEvent.click(await screen.findByRole('button', { name: /Email or SMS Code \/ Magic Link/i }));
    await userEvent.click(screen.getByRole('button', { name: /SMS/i }));
    await userEvent.click(screen.getByRole('button', { name: /Send Code & Magic Link/i }));

    await waitFor(() => {
      expect(api.sendRecoveryCode).toHaveBeenCalledWith(
        expect.objectContaining({ channel: 'sms' }),
      );
    });

    const codeInput = await screen.findByLabelText(/6-Digit Verification Code/i);
    await userEvent.type(codeInput, '654321');
    await userEvent.click(screen.getByRole('button', { name: /Verify Code & Continue/i }));

    await waitFor(() => {
      expect(api.verifyRecoveryCode).toHaveBeenCalledWith({
        challengeId: 'chg-123',
        code: '654321',
      });
      expect(onAuth).toHaveBeenCalledTimes(1);
    });
  });

  it('supports Forgot Password reset with 6-digit code and new password', async () => {
    vi.mocked(api.getAuthStatus).mockResolvedValue({ configured: true });
    vi.mocked(api.getAuthProviders).mockResolvedValue({
      password: { configured: true },
      passkey: { enabled: false, has_passkeys: false, count: 0 },
      passwordless: {
        enabled: true,
        email: true,
        sms: false,
        masked_email: 'g***@example.com',
        masked_phone: null,
      },
    });
    vi.mocked(api.sendRecoveryCode).mockResolvedValue({
      ok: true,
      challengeId: 'chg-reset-1',
      channel: 'email',
      maskedDestination: 'g***@example.com',
      expiresInSeconds: 600,
    });
    vi.mocked(api.verifyRecoveryCode).mockResolvedValue({
      ok: true,
      passwordUpdated: true,
      nextPath: '/',
    });

    const onAuth = vi.fn();
    render(<LoginPage onAuthenticated={onAuth} />);

    await userEvent.click(await screen.findByRole('button', { name: /Forgot password\?/i }));
    await userEvent.click(screen.getByRole('button', { name: /Send Reset Code/i }));

    await waitFor(() => {
      expect(api.sendRecoveryCode).toHaveBeenCalledWith(
        expect.objectContaining({ channel: 'email' }),
      );
    });

    await userEvent.type(await screen.findByLabelText(/6-Digit Verification Code/i), '123456');
    await userEvent.type(screen.getByLabelText(/New Password/i), 'NewStrongPass123!');
    await userEvent.click(screen.getByRole('button', { name: /Reset Password & Continue/i }));

    await waitFor(() => {
      expect(api.verifyRecoveryCode).toHaveBeenCalledWith({
        challengeId: 'chg-reset-1',
        code: '123456',
        newPassword: 'NewStrongPass123!',
      });
      expect(onAuth).toHaveBeenCalledTimes(1);
    });
  });
});
