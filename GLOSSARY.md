# Glossary

This is PixelSlash's domain language: each term is defined once, and the docs, the code and the review app use it in this sense.

**Shot**:
One captured image of a page under a fixed name, platform, browser, viewport and theme.
_Avoid_: snapshot, screenshot

**Main**:
The side of a comparison that a change is measured against: the version you ship today.

**Branch**:
The side of a comparison that holds the change.

**Baseline**:
On a server, the stored shot a new shot is measured against.

**Build**:
One uploaded set of shots for one commit, held for review.

**Region**:
A box around nearby changed pixels, of kind change, noise, shift or moved.

**Speck**:
A changed spot too small to be a region: counted, not shown.

**Noise**:
A region of small, even colour differences. It does not make a run changed.

**Shift**:
A region explained by one sub-pixel move. It does not make a run changed.

**Threshold**:
How far a pixel's colour may differ before the pixel counts as changed.
_Avoid_: tolerance

**Fingerprint**:
What rendered a shot: the image digest, the browser and the fonts.

**Pinned image**:
The capture container image, pinned by digest, that makes the same pixels on any machine.

**Flaky shot**:
A shot whose recaptures disagree with each other.
_Avoid_: flake alone, which means a test that fails and then passes on the same code

**Variant**:
One browser, viewport and theme combination of a page.
