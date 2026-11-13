import { redirect } from 'next/navigation';

// The old Jarvis page became /insights (charts); talking to Jarvis lives on /chat. Kept for old links.
export default function JarvisRedirect() {
  redirect('/insights');
}
