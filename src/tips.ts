// Wording shared by the app and the offline web flasher.

/** Shown wherever someone picks a region, preset or frequency. */
export const REGION_NOTE =
  "There is no universal region or radio preset. Check what your device supports and the rules where you are. Forge doesn't decide what is legal.";

/** Asked when an ESP32 board can't be put in update mode over USB. Forge then waits for it. */
export const BUTTONS_ASK =
  "Now hold the board's BOOT button (it may be marked USER or PRG), tap RESET (RST), then let go of BOOT. Keep the cable in: Forge carries on by itself.";

/** What to try when a board or radio isn't found, or stops answering. */
export const CONNECT_TIPS: string[] = [
  "Wait for the device to finish starting, about 30 seconds after plugging it in, then try again.",
  "Use a USB data cable. Many charging cables carry power only.",
  "Close other apps that may be using the port, such as a serial monitor, another flasher or a browser tab.",
  "Try another USB port, plugged straight into the computer instead of through a hub.",
  "On Linux, your user must be in the dialout group (uucp on some systems). Add it, then sign out and back in.",
];

/** True for errors the connection tips can help with: port trouble or a device that doesn't answer. */
export const isConnectTrouble = (error: string): boolean =>
  /couldn't open|didn't answer(?! the login)|timed out|time-?out|lost the connection|closed the connection|settings came back|update mode|no usb|not found|access denied|permission denied|busy/i.test(error);
