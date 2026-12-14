# No-photo zones (Phase 10)

These are the places where DrayVision refuses driver photos. The app checks before it opens
the camera. The API checks again on upload, against the facility, the pin, the EXIF location
and the device location. Either way the driver sees why.

`zones.json` **ships empty on purpose.** We don't guess where photography is prohibited, and
every zone must name a source a reviewer can check.

```json
{
  "id": "zone-<slug>",
  "name": "Installation or area name",
  "reason": "What the driver sees, e.g. 'Photography of this installation is prohibited (18 U.S.C. §795).'",
  "center": { "lng": -74.0, "lat": 40.0 },
  "radius_m": 1500,
  "source": "Who says so: the statute, the facility security notice, the operator's letter",
  "source_url": "https://… or null",
  "verified_at": "2026-12-06T00:00:00.000Z"
}
```

What belongs here:

- **Military and other federal installations** where photography is restricted, with the
  posted notice or statute as the source.
- **Secure terminal areas**, when the terminal's own published rules or a written request from
  the operator prohibit photography. Name the document. Photos of a truck entrance from the
  public road outside the gate are what we want. Photos inside the secure area never are.
- **Operator requests** that a reviewer upheld through the operator dispute channel
  (`POST /facilities/:id/operator-flags`). The decision is in the moderation log.

A circle is deliberately coarse. Make it generous: a refused photo costs a driver a moment,
and a photo of a secure area can cost far more.
