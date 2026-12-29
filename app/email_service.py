"""
Email sending via SMTP (smtplib).
Configure via env vars: SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM, APP_URL.
If SMTP_HOST is empty, all send calls are silently skipped (useful in dev).
"""
import ssl
import smtplib
import logging
from email.mime.text import MIMEText
from email.mime.multipart import MIMEMultipart

from app.config import SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM, SMTP_TLS, APP_URL

logger = logging.getLogger(__name__)

TIMEOUT = 30  # seconds


def smtp_configured() -> bool:
    return bool(SMTP_HOST and SMTP_USER and SMTP_PASS)


def send_email(to: str, subject: str, html: str, text: str = "") -> bool:
    """Send an email. Returns True on success, False otherwise."""
    if not smtp_configured():
        logger.debug(f"SMTP not configured — skipping email to {to}")
        return False

    msg = MIMEMultipart("alternative")
    msg["Subject"] = subject
    msg["From"] = SMTP_FROM or SMTP_USER
    msg["To"] = to

    if text:
        msg.attach(MIMEText(text, "plain", "utf-8"))
    msg.attach(MIMEText(html, "html", "utf-8"))

    # App passwords may be written with spaces for readability — strip them
    password = SMTP_PASS.replace(" ", "")

    ctx = ssl.create_default_context()

    try:
        if SMTP_TLS:
            # STARTTLS — port 587
            logger.info(f"Connecting to {SMTP_HOST}:{SMTP_PORT} via STARTTLS…")
            with smtplib.SMTP(SMTP_HOST, SMTP_PORT, timeout=TIMEOUT) as s:
                s.ehlo()
                s.starttls(context=ctx)
                s.ehlo()
                s.login(SMTP_USER, password)
                s.sendmail(msg["From"], [to], msg.as_string())
        else:
            # SSL — port 465
            logger.info(f"Connecting to {SMTP_HOST}:{SMTP_PORT} via SSL…")
            with smtplib.SMTP_SSL(SMTP_HOST, SMTP_PORT, context=ctx, timeout=TIMEOUT) as s:
                s.ehlo()
                s.login(SMTP_USER, password)
                s.sendmail(msg["From"], [to], msg.as_string())

        logger.info(f"✓ Email sent to {to}: {subject}")
        return True
    except smtplib.SMTPAuthenticationError as e:
        logger.error(f"SMTP auth failed for {SMTP_USER}: {e} — check App Password")
        return False
    except smtplib.SMTPException as e:
        logger.error(f"SMTP error sending to {to}: {e}")
        return False
    except OSError as e:
        logger.error(f"Network error sending to {to}: {e}")
        return False
    except Exception as e:
        logger.error(f"Unexpected error sending to {to}: {type(e).__name__}: {e}")
        return False


def send_verification_email(to: str, code: str, username: str = "") -> bool:
    # Kept deliberately short — just the code, nothing else to read past.
    subject = "Код подтверждения регистрации"
    html = f"""
    <div style="font-family:sans-serif;padding:16px">
      <p>Ваш код подтверждения регистрации:</p>
      <p style="font-size:28px;font-weight:700;letter-spacing:4px;margin:8px 0">{code}</p>
    </div>
    """
    text = f"Ваш код подтверждения регистрации:\n\n{code}"
    return send_email(to, subject, html, text)


def send_password_reset(to: str, reset_token: str, username: str = "") -> bool:
    reset_url = f"{APP_URL}/#reset/{reset_token}"
    subject = "Восстановление пароля"
    html = f"""
    <div style="font-family:sans-serif;padding:16px">
      <p>Восстановление пароля:</p>
      <p><a href="{reset_url}">{reset_url}</a></p>
    </div>
    """
    text = f"Восстановление пароля:\n\n{reset_url}"
    return send_email(to, subject, html, text)


def send_new_message_notification(to: str, sender_name: str, preview: str, chat_url: str, time_str: str = "") -> bool:
    # Kept deliberately short — sender, the message itself, and when it was
    # sent, plus a link to open it. No extra wrapping text.
    subject = f"Новое сообщение от {sender_name}"
    when = f" в {time_str}" if time_str else ""
    html = f"""
    <div style="font-family:sans-serif;padding:16px">
      <p>Новое сообщение от {sender_name}:</p>
      <p>{preview[:200]}{when}</p>
      <p><a href="{chat_url}">Открыть чат</a></p>
    </div>
    """
    text = f"Новое сообщение от {sender_name}:\n\n{preview[:200]}{when}\n{chat_url}"
    return send_email(to, subject, html, text)
