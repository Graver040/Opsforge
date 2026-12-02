import '@fontsource/barlow-condensed/600.css';
import '@fontsource/barlow-condensed/700.css';
import '@fontsource/barlow-condensed/800.css';
import '@fontsource/dm-sans/400.css';
import '@fontsource/dm-sans/500.css';
import '@fontsource/dm-sans/600.css';
import '@fontsource/dm-sans/700.css';
import './globals.css';

export const metadata = {
  title: 'OpsForge | Incident Desk',
  description: 'Incident response, service ownership, and operations in one workspace.',
};

export default function RootLayout({ children }) {
  return <html lang="en"><body>{children}</body></html>;
}
