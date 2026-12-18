import * as THREE from 'three';

// A wrapping volume in world space keeps the rain stable as the camera pans.
// Each pair of vertices describes the head and tail of one wind-blown drop.
export function makeRain(count: number) {
  const geometry = new THREE.BufferGeometry(), points = new Float32Array(count * 6);
  for (let i = 0; i < points.length; i += 6) {
    for (let j = 0; j < 3; j++) points[i + j] = points[i + j + 3] = Math.random();
  }
  geometry.setAttribute('position', new THREE.BufferAttribute(points, 3));
  const material = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false,
    uniforms: {
      center: { value: new THREE.Vector3() }, span: { value: 1 }, clock: { value: 0 },
      offset: { value: new THREE.Vector2() }, drift: { value: new THREE.Vector2() }, strength: { value: 0 },
    },
    vertexShader: `
      uniform vec3 center;
      uniform vec2 drift, offset;
      uniform float span, clock, strength;
      varying float opacity;
      void main(){
        float endPoint = float(gl_VertexID % 2);
        vec3 velocity = vec3(drift.x, -0.54 - 0.23*position.x, drift.y);
        vec3 local = fract(position + vec3(offset.x,velocity.y*clock,offset.y) - center/span + 0.5) - 0.5;
        vec3 world = center + (local - velocity*endPoint*0.009)*span;
        vec4 eye = viewMatrix*vec4(world,1.);
        float fade = 1.0-smoothstep(0.35,0.5,max(max(abs(local.x),abs(local.z)),abs(local.y)));
        opacity = strength*fade*(0.145-0.135*endPoint)*smoothstep(1.0,9.0,-eye.z);
        gl_Position = projectionMatrix*eye;
      }`,
    fragmentShader: `
      varying float opacity;
      void main(){ gl_FragColor = vec4(0.68,0.79,0.92,opacity); }
    `,
  });
  const rain = new THREE.LineSegments(geometry, material);
  rain.frustumCulled = false; rain.renderOrder = 13;
  return rain;
}
