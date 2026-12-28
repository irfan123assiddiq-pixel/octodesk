use super::{Analyzer, Origin, SIZE, Terrain};
use windows::{
    Win32::{
        Foundation::{E_FAIL, HMODULE, RECT},
        Graphics::{
            Direct3D::D3D_DRIVER_TYPE_UNKNOWN,
            Direct3D11::*,
            Dxgi::{Common::*, *},
        },
    },
    core::{Error, Interface, Result},
};

pub(super) struct Patch {
    output: IDXGIOutputDuplication,
    bounds: RECT,
    context: ID3D11DeviceContext,
    staging: ID3D11Texture2D,
    cached: Option<Origin>,
    pending: bool,
}

fn fits(r: RECT, (x, y): Origin) -> bool {
    x >= r.left && y >= r.top && x + SIZE as i32 <= r.right && y + SIZE as i32 <= r.bottom
}

impl Patch {
    pub fn open(origin: Origin) -> Result<Self> {
        // SAFETY: all COM resources are created and used on the scanner thread.
        unsafe {
            let factory: IDXGIFactory1 = CreateDXGIFactory1()?;
            for i in 0.. {
                let adapter = factory.EnumAdapters1(i)?;
                for j in 0.. {
                    let Ok(output) = adapter.EnumOutputs(j) else {
                        break;
                    };
                    let desc = output.GetDesc()?;
                    if !desc.AttachedToDesktop.as_bool()
                        || !fits(desc.DesktopCoordinates, origin)
                        || desc.Rotation != DXGI_MODE_ROTATION_IDENTITY
                    {
                        continue;
                    }
                    let mut device = None;
                    let mut context = None;
                    D3D11CreateDevice(
                        &adapter,
                        D3D_DRIVER_TYPE_UNKNOWN,
                        HMODULE::default(),
                        D3D11_CREATE_DEVICE_FLAG(0),
                        None,
                        D3D11_SDK_VERSION,
                        Some(&mut device),
                        None,
                        Some(&mut context),
                    )?;
                    let device = device.ok_or(Error::from_hresult(E_FAIL))?;
                    let output = output.cast::<IDXGIOutput1>()?.DuplicateOutput(&device)?;
                    let mut staging = None;
                    device.CreateTexture2D(
                        &D3D11_TEXTURE2D_DESC {
                            Width: SIZE as u32,
                            Height: SIZE as u32,
                            ArraySize: 1,
                            MipLevels: 1,
                            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                            SampleDesc: DXGI_SAMPLE_DESC {
                                Count: 1,
                                Quality: 0,
                            },
                            Usage: D3D11_USAGE_STAGING,
                            CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                            ..Default::default()
                        },
                        None,
                        Some(&mut staging),
                    )?;
                    return Ok(Self {
                        output,
                        bounds: desc.DesktopCoordinates,
                        context: context.ok_or(Error::from_hresult(E_FAIL))?,
                        staging: staging.ok_or(Error::from_hresult(E_FAIL))?,
                        cached: None,
                        pending: false,
                    });
                }
            }
        }
        Err(Error::from_hresult(E_FAIL))
    }

    pub fn pending(&self) -> bool {
        self.pending
    }

    pub fn read(&mut self, origin: Origin, analyzer: &mut Analyzer) -> Result<Option<Terrain>> {
        if !fits(self.bounds, origin) {
            return Err(Error::from_hresult(E_FAIL));
        }
        let left = (origin.0 - self.bounds.left) as u32;
        let top = (origin.1 - self.bounds.top) as u32;
        let region = D3D11_BOX {
            left,
            top,
            right: left + SIZE as u32,
            bottom: top + SIZE as u32,
            front: 0,
            back: 1,
        };
        // SAFETY: the box is inside an unrotated BGRA output. Only the small
        // staging texture is mapped. Release every acquired frame, even on failure.
        unsafe {
            let mut resource = None;
            let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
            if !self.pending || self.cached != Some(origin) {
                self.pending = false;
                match self.output.AcquireNextFrame(0, &mut info, &mut resource) {
                    Ok(()) => {
                        if info.LastPresentTime == 0
                            && self.cached == Some(origin)
                            && !info.ProtectedContentMaskedOut.as_bool()
                            && let Some(terrain) = analyzer.unchanged(origin)
                        {
                            self.output.ReleaseFrame()?;
                            return Ok(Some(terrain));
                        }
                        if let Some(source) =
                            resource.and_then(|r| r.cast::<ID3D11Texture2D>().ok())
                            && !info.ProtectedContentMaskedOut.as_bool()
                        {
                            self.context.CopySubresourceRegion(
                                &self.staging,
                                0,
                                0,
                                0,
                                0,
                                &source,
                                0,
                                Some(&region),
                            );
                            self.cached = Some(origin);
                        } else {
                            self.cached = None;
                        }
                        self.output.ReleaseFrame()?;
                    }
                    // A static desktop produces no new frames.
                    Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => {
                        if self.cached != Some(origin) {
                            return Ok(None);
                        }
                        if let Some(terrain) = analyzer.unchanged(origin) {
                            return Ok(Some(terrain));
                        }
                    }
                    Err(e) => return Err(e),
                }
            }
            if self.cached != Some(origin) {
                return Err(Error::from_hresult(E_FAIL));
            }
            let mut map = D3D11_MAPPED_SUBRESOURCE::default();
            // Never stall the window scanner waiting on the GPU. Retry the
            // same staged region on its next tick unless the crop changed.
            match self.context.Map(
                &self.staging,
                0,
                D3D11_MAP_READ,
                D3D11_MAP_FLAG_DO_NOT_WAIT.0 as u32,
                Some(&mut map),
            ) {
                Err(e) if e.code() == DXGI_ERROR_WAS_STILL_DRAWING => {
                    if !self.pending {
                        self.context.Flush();
                    }
                    self.pending = true;
                    return Ok(None);
                }
                Err(e) => return Err(e),
                Ok(()) => self.pending = false,
            }
            let pitch = map.RowPitch as usize;
            let bytes =
                std::slice::from_raw_parts(map.pData.cast::<u8>(), pitch * (SIZE - 1) + 4 * SIZE);
            let terrain = analyzer.analyze(origin, bytes, pitch);
            self.context.Unmap(&self.staging, 0);
            Ok(Some(terrain))
        }
    }
}
