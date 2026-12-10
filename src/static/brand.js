// Brand configuration for the graph viewer UI.
// This is the ONLY JS file that differs between branded branches.
//
// chatLogo is the Chromatic Meniscus Orb Persona mark.
// Geometry uses viewBox="-1 -1 2 2" so coords drop in without scaling.
window.BRAND = {
  name: 'Persona',
  tagline: 'Memory that grows with you',
  agent: 'agent',
  agents: 'agents',
  Agent: 'Persona',
  company: 'Persona',
  // Chromatic Meniscus Orb mark: pitch-black hollow obsidian core with 7-band Cauchy prism dispersion ring.
  chatLogo: '<svg height="20" viewBox="-1 -1 2 2" xmlns="http://www.w3.org/2000/svg" style="flex-shrink:0;display:block;overflow:visible" aria-label="Persona"><defs><radialGradient id="spore-orb-ring" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#000000"/><stop offset="56%" stop-color="#000000"/><stop offset="65%" stop-color="#850608"/><stop offset="71%" stop-color="#ff3608"/><stop offset="77%" stop-color="#ffc012"/><stop offset="82%" stop-color="#22f568"/><stop offset="88%" stop-color="#0ce6ff"/><stop offset="94%" stop-color="#1545ff"/><stop offset="99%" stop-color="#5a1ef0"/><stop offset="100%" stop-color="#10183a"/></radialGradient><radialGradient id="spore-orb-f1" cx="0.58" cy="-0.48" r="0.34" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#fffaf0" stop-opacity="0.95"/><stop offset="48%" stop-color="#ffd26a" stop-opacity="0.45"/><stop offset="100%" stop-color="#ff5500" stop-opacity="0"/></radialGradient><radialGradient id="spore-orb-f2" cx="-0.56" cy="0.50" r="0.36" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#dcfbff" stop-opacity="0.9"/><stop offset="48%" stop-color="#16dcff" stop-opacity="0.42"/><stop offset="100%" stop-color="#2240ff" stop-opacity="0"/></radialGradient><clipPath id="spore-orb-clip"><circle cx="0" cy="0" r="0.96"/></clipPath></defs><g clip-path="url(#spore-orb-clip)"><circle cx="0" cy="0" r="0.96" fill="url(#spore-orb-ring)"/><circle cx="0" cy="0" r="0.96" fill="url(#spore-orb-f1)"/><circle cx="0" cy="0" r="0.96" fill="url(#spore-orb-f2)"/><ellipse cx="-0.025" cy="0.02" rx="0.63" ry="0.60" transform="rotate(-18)" fill="#000000"/></g><circle cx="0" cy="0" r="0.95" fill="none" stroke="#8cb6ff" stroke-opacity="0.55" stroke-width="0.045"/></svg>',
  // Header text next to logo
  chatHeaderText: 'Persona',
};
