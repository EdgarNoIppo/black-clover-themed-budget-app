/* ==================================================================
   ART CONFIG: swap the built-in SVG art for your own images.

   Put image files in the assets/ folder using the paths below. When a
   file is there, the app shows it. When it's missing, the built-in SVG
   art is used, so you can replace one piece at a time.

   Want a different file name or format (.webp, .gif, .jpg)? Just
   change the path here. Set a slot to null to always use the SVG.
   Sizes and editing tips: see ART-GUIDE.md.
   ================================================================== */
window.ART_CONFIG = {
  // Full header backdrop behind the title. Replaces the wings AND the crown.
  hero: 'assets/hero.png',

  // Only the crown at the top-center of the header. The wings stay.
  // Ignored when a hero image is loaded.
  crown: 'assets/crown.png',

  // Sword nav tabs. Blade pointing RIGHT, hilt on the LEFT.
  swords: {
    command: 'assets/swords/command-broad-blade.svg', // Command Center
    debts: 'assets/swords/debts-thin-blade.svg',     // Debts / Devils
    budget: 'assets/swords/budget-flat-blade.svg',   // Monthly Budget
    bills: 'assets/swords/bills-katana.svg'      // Recurring Bills
  },

  // Mascot. "default" is used for any mood that has no picture of its own.
  // Moods: neutral (no data yet), smirk (doing fine), hyped (under budget,
  // big extra attack), worried (a category is 85%+ used), panic (over budget
  // or negative cash flow), party (a debt was just EXORCISED / new month).
  mascot: {
    default: 'assets/mascot/default.png',
    neutral: 'assets/mascot/neutral.png',
    smirk: 'assets/mascot/smirk.png',
    hyped: 'assets/mascot/hyped.png',
    worried: 'assets/mascot/worried.png',
    panic: 'assets/mascot/panic.png',
    party: 'assets/mascot/party.png'
  },

  // Name shown on the speech bubble.
  mascotName: 'NIBBS'
};
