/** @type {import('tailwindcss').Config} */
export default {
  content: ["./client/index.html", "./client/src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      fontFamily: {
        sans: ["Poppins", "sans-serif"],
      },
      colors: {
        zen: {
          bg: "#f9f7f2",
          // Brand tokens use Tailwind's RGB-triplet-with-CSS-variable pattern.
          // The variable holds the RGB channels (e.g. "30 151 127"); Tailwind
          // composes that with alpha via <alpha-value>. Defaults are set in
          // client/src/index.css :root and overridden at runtime by
          // applyPaletteToRoot() from the brand color picker.
          primary: "rgb(var(--zen-primary) / <alpha-value>)",
          "primary-dark": "rgb(var(--zen-primary-dark) / <alpha-value>)",
          accent: "rgb(var(--zen-accent) / <alpha-value>)",
          "text-dark": "rgb(var(--zen-text-dark) / <alpha-value>)",
          dark: "#1a1f24",
          gray: "#8a94a6",
          border: "#e2e8f0",
        },
      },
      animation: {
        "fade-in": "fadeIn 0.4s ease-out forwards",
        "slide-in-right": "slideInRight 0.6s cubic-bezier(0.22, 1, 0.36, 1) forwards",
        "slide-up": "slideUp 0.5s cubic-bezier(0.16, 1, 0.3, 1) forwards",
        "pulse-dot": "pulseDot 1.4s infinite ease-in-out both",
        "pill-pulse": "pillPulse 1.8s ease-in-out infinite",
      },
      keyframes: {
        fadeIn: {
          "0%": { opacity: "0", transform: "translateY(10px)" },
          "100%": { opacity: "1", transform: "translateY(0)" },
        },
        slideInRight: {
          "0%": { opacity: "0", transform: "translateX(40px)" },
          "100%": { opacity: "1", transform: "translateX(0)" },
        },
        slideUp: {
          "0%": { opacity: "0", transform: "translateY(20px)" },
          "100%": { opacity: "1", transform: "translateY(0)" },
        },
        pulseDot: {
          "0%, 80%, 100%": { transform: "scale(0)" },
          "40%": { transform: "scale(1)" },
        },
        pillPulse: {
          "0%, 100%": { boxShadow: "0 0 0 0 rgba(30,151,127,0.45)" },
          "50%": { boxShadow: "0 0 0 5px rgba(30,151,127,0)" },
        },
      },
    },
  },
  plugins: [],
};
