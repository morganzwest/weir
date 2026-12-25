// How the site says you get Weir.

/**
 * The one-line switch. While it is false the site says Weir is an early preview, shows the steps
 * for running it from source and marks the one-command installer as not ready. Set it to true
 * once a release with install.sh is out: the bar at the top, the home page, the Install page and
 * the questions change together.
 */
export const INSTALLER_LIVE: boolean = false;

/** Served by the /install.sh redirect in next.config.ts, which points at the latest release. */
export const INSTALL_COMMAND = 'curl -fsSL https://weir.morganwest.me/install.sh | sudo sh';
