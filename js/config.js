// Site configuration. Both values are public by design: they ship to every visitor's browser.
//
// LASTFM_API_KEY     Free key from https://www.last.fm/api/account/create
//                    Enables "Import from Last.fm" (full scrobble history, no download needed).
// SPOTIFY_CLIENT_ID  Client ID of an app from https://developer.spotify.com/dashboard
//                    Enables "Spotify live" (current top artists/songs + last 50 plays).
//                    In Spotify's Development Mode only accounts you add in the dashboard
//                    (max. 5) can connect. Register this site's URL as a Redirect URI,
//                    e.g. https://rewind.kstutz.ch/
//
// Leave a value empty to hide that feature.
export const LASTFM_API_KEY = '';
export const SPOTIFY_CLIENT_ID = '82150aa19ce148e38d96fe409add0b10';
