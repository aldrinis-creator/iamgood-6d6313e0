# Architecture rules

- Keep Edge Function authentication in the shared request guard; scheduled global work requires internal credentials or a server-verified administrator.
- Grant privileged roles only through protected server administration, never signup metadata or profile contact matches.
- Keep missed-check-in SOS recovery atomic in the service-only database helper used by both the check-in trigger and function-local recovery sweep; this prevents duplicate audits and guardian all-clears during concurrent recovery.
- Generate pharmacy messages from a persisted order authorized to the caller; browser WhatsApp fallback remains available.
- Clean user-supplied report fragments with DOMPurify and escape plain report fields; keep share URLs out of inline JavaScript.- Scheduled edge function jobs use the managed HTTP scheduler (Bearer LOVABLE_CRON_SECRET), accepted by isCronRequest in the shared guard; never read vault secrets in cron SQL.
